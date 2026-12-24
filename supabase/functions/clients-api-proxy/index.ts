import { authenticate } from "../_shared/auth.ts";
import { ALLOWED_ENVIRONMENTS, ALLOWED_ORGS, checkClientsRequest } from "../_shared/clients-request.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-api-key, x-app-jwt, x-session-token, x-client-info, apikey, content-type, x-environment, x-org-id, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const CLIENTS_API_URL = "https://ckrglmxxsrctofupqrgl.supabase.co/functions/v1/clients-api";
const EXTERNAL_API_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNrcmdsbXh4c3JjdG9mdXBxcmdsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI3ODQxMzgsImV4cCI6MjA4ODM2MDEzOH0.ArvthPlj5wq4LdNnJWA9t85DQr_BELyzPCGVcXBP5TQ";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const json = (payload: unknown, status: number) =>
      new Response(JSON.stringify(payload), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

    if (req.method !== "POST") return json({ error: "POST required" }, 405);

    const environment = (req.headers.get("x-environment") || "production").trim();
    const orgId = (req.headers.get("x-org-id") || "").trim();

    // The org and environment pick which company API key is used, so they
    // must be known values — never fall back to another company's key.
    if (!(ALLOWED_ORGS as readonly string[]).includes(orgId)) return json({ error: "Unknown organisation", code: "invalid_org" }, 400);
    if (!(ALLOWED_ENVIRONMENTS as readonly string[]).includes(environment)) return json({ error: "Unknown environment", code: "invalid_environment" }, 400);

    // Caller must be a signed-in staff member (or a system with its own valid
    // key) for this exact org + environment before we lend the company key.
    const principal = await authenticate(req, { orgId, environment, sessionOnly: true });
    if (!principal) {
      return json({ error: "Your session has expired. Please sign in again.", code: "unauthorized" }, 401);
    }

    const orgUpper = orgId === "stridekidz" ? "SK" : "OTG";
    const envSuffix = environment === "sandbox" ? "SB" : "PROD";
    const apiKey = (Deno.env.get(`AUTH_API_KEY_${orgUpper}_${envSuffix}`) ||
                   Deno.env.get(environment === "sandbox" ? "AUTH_API_KEY_SANDBOX" : "AUTH_API_KEY_PROD") || "").trim();

    if (!apiKey) {
      return json({ error: "API key not configured for this environment" }, 500);
    }

    // Only forward the lookups and creates the app itself needs.
    let parsed: unknown;
    try {
      parsed = await req.json();
    } catch (_e) {
      return json({ error: "Request body must be JSON" }, 400);
    }
    const check = checkClientsRequest(parsed);
    if (!check.ok) return json({ error: check.error, code: "not_allowed" }, 400);
    const body = JSON.stringify(parsed);

    const response = await fetch(CLIENTS_API_URL, {
      method: "POST",
      headers: {
        "apikey": EXTERNAL_API_KEY,
        "x-api-key": apiKey,
        "x-org-id": orgId,
        "x-environment": environment,
        "Content-Type": "application/json",
      },
      body,
    });

    const data = await response.text();
    return new Response(data, {
      status: response.status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("Clients API proxy error:", err);
    return new Response(
      JSON.stringify({ error: "Internal server error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
