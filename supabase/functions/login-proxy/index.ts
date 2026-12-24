// Login proxy — forwards login + verify-2fa to the Federated Gateway auth-app.
// On 2FA success we mint a signed `ses_local_...` session bound to the
// organisation and environment the person signed in to. The 2FA challenge is
// wrapped the same way, so the environment chosen at the password step cannot
// be swapped at the code step. `_shared/auth.ts` verifies these sessions.

import { KNOWN_ORGS, SESSION_PREFIX, companyKey, normalizeEnvironment, readSignedToken, signToken } from "../_shared/auth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-api-key, x-app-jwt, x-session-token, x-client-info, apikey, content-type, x-environment, x-org-id, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const LOGIN_URL = "https://ckrglmxxsrctofupqrgl.supabase.co/functions/v1/login-user";
const EXTERNAL_API_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNrcmdsbXh4c3JjdG9mdXBxcmdsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI3ODQxMzgsImV4cCI6MjA4ODM2MDEzOH0.ArvthPlj5wq4LdNnJWA9t85DQr_BELyzPCGVcXBP5TQ";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const CHALLENGE_PREFIX = "chl_";

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });


const normalizeAuthFailure = (data: any, fallback: string) => {
  const raw = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : fallback;
  const lower = raw.toLowerCase();

  if (lower.includes("invalid or expired challenge")) {
    return {
      success: false,
      error: "Invalid or expired challenge token",
      code: "challenge_expired",
    };
  }

  if (lower.includes("invalid") && (lower.includes("totp") || lower.includes("2fa") || lower.includes("code"))) {
    return {
      success: false,
      error: "Invalid verification code",
      code: "invalid_2fa_code",
    };
  }

  if (lower.includes("invalid login") || lower.includes("invalid credentials") || lower.includes("password")) {
    return {
      success: false,
      error: "Incorrect email or password",
      code: "invalid_credentials",
    };
  }

  return {
    success: false,
    error: raw,
    code: data?.code || "auth_failed",
  };
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { action, environment: rawEnvironment, org_id, ...body } = await req.json();
    const orgId = typeof org_id === "string" ? org_id.trim() : "";
    if (!(KNOWN_ORGS as readonly string[]).includes(orgId)) {
      return jsonResponse({ success: false, error: "Unknown organisation", code: "invalid_org" }, 400);
    }
    const environment = normalizeEnvironment(rawEnvironment ?? "production");

    if (action === "verify-2fa") {
      // The challenge carries the org + environment of the password step.
      const challenge = await readSignedToken(CHALLENGE_PREFIX, body.challenge_token);
      if (!challenge || challenge.org !== orgId || typeof challenge.c !== "string") {
        return jsonResponse({ success: false, error: "Invalid or expired challenge token", code: "challenge_expired" });
      }
      const sessionEnv = normalizeEnvironment(challenge.env);
      const response = await fetch(LOGIN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: EXTERNAL_API_KEY,
          "x-org-id": orgId,
        },
        body: JSON.stringify({
          action: "verify-2fa",
          challenge_token: challenge.c,
          totp_code: body.totp_code,
        }),
      });

      const data = await response.json();
      if (response.ok && data?.success && data?.user?.id) {
        data.environment = sessionEnv;
        // Only our own session is handed to the browser.
        for (const k of ["session_token", "access_token"]) delete data[k];
        for (const k of ["token", "session_token", "access_token"]) delete data.user[k];
        data.token = await signToken(SESSION_PREFIX, {
          sub: data.user.id,
          email: data.user.email,
          role: data.user.role,
          name: `${data.user.first_name ?? ""} ${data.user.last_name ?? ""}`.trim(),
          org: orgId,
          env: sessionEnv,
        }, SESSION_TTL_MS);
      } else if (response.ok && data && typeof data === "object") {
        delete data.token;
      }

      // 2FA validation failures are expected user-correctable states. Return
      // 200 with a structured body so the React login form can show a message
      // instead of the preview/runtime treating the 401 as a fatal error.
      if (!response.ok && response.status === 401) {
        return jsonResponse(normalizeAuthFailure(data, "Verification failed"));
      }

      return jsonResponse(data, response.status);
    }

    // Login action — this app's own gateway key for the org + environment.
    const apiKey = companyKey(orgId, environment);

    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: "API key not configured for this environment" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    const response = await fetch(LOGIN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: EXTERNAL_API_KEY,
        "x-org-id": orgId,
      },
      body: JSON.stringify({
        email: body.email,
        password: body.password,
        api_key: apiKey,
      }),
    });

    const data = await response.json();
    if (!response.ok && response.status === 401) {
      return jsonResponse(normalizeAuthFailure(data, "Login failed"));
    }

    // Normalize the 2FA challenge shape. Upstream has used several key names
    // (requires_2fa / requires2FA / two_factor_required / mfa_required) and
    // sometimes only returns a challenge token. The browser only understands
    // `requires_2fa` + `challenge_token`, so map everything onto that here.
    if (response.ok && data && typeof data === "object") {
      const d = data as Record<string, any>;
      const challenge =
        d.challenge_token || d.challengeToken || d.challenge ||
        d.mfa_token || d.two_factor_token || d.user?.challenge_token || "";
      const flag =
        d.requires_2fa ?? d.requires2FA ?? d.two_factor_required ??
        d.mfa_required ?? d.requiresTwoFactor ?? (challenge ? true : undefined);
      // Never pass the raw upstream challenge or any upstream session on.
      for (const k of ["challengeToken", "challenge", "mfa_token", "two_factor_token", "token", "session_token", "access_token"]) delete d[k];
      if (d.user && typeof d.user === "object") for (const k of ["challenge_token", "token", "session_token", "access_token"]) delete d.user[k];
      delete d.challenge_token;
      if (flag) {
        d.requires_2fa = true;
        if (challenge) {
          d.challenge_token = await signToken(CHALLENGE_PREFIX, { c: String(challenge), org: orgId, env: environment }, CHALLENGE_TTL_MS);
        }
      }
      console.log("login-proxy login response keys:", Object.keys(d).join(","), "requires_2fa=", d.requires_2fa, "hasChallenge=", !!d.challenge_token);
    }

    return jsonResponse(data, response.status);

  } catch (err) {
    console.error("Login proxy error:", err);
    return jsonResponse({ error: "Internal server error" }, 500);
  }
});
