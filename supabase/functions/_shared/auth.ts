// Federated Gateway auth helpers.
//
// Two credential types are accepted on inbound requests:
//   1. `x-api-key: <prod_... | sb_...>` — system integration key. The gateway
//      must confirm it AND list this invoice system among the systems the key
//      may act on. Keys are only accepted on the integration endpoints.
//   2. `x-app-jwt: <ses_local_...>` (or Authorization: Bearer) — a staff
//      session minted by login-proxy after a successful 2FA sign-in. It is
//      bound to one organisation and one environment and is valid nowhere else.

const GATEWAY_BASE = "https://ckrglmxxsrctofupqrgl.supabase.co/functions/v1";
const CLIENTS_API_URL = `${GATEWAY_BASE}/clients-api`;
const EXTERNAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNrcmdsbXh4c3JjdG9mdXBxcmdsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI3ODQxMzgsImV4cCI6MjA4ODM2MDEzOH0.ArvthPlj5wq4LdNnJWA9t85DQr_BELyzPCGVcXBP5TQ";

export const KNOWN_ORGS = ["otg_lab", "stridekidz"] as const;

/** "production" or "sandbox" — anything that is not production is sandbox. */
export function normalizeEnvironment(value: unknown): "production" | "sandbox" {
  return String(value ?? "").trim().toLowerCase() === "production" ? "production" : "sandbox";
}

const env = (name: string): string => (globalThis as any).Deno?.env.get(name) || "";

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { at: number; principal: Principal }>();
const ownSystemCache = new Map<string, { at: number; id: string }>();

export type PrincipalKind = "api_key" | "session";

export interface Principal {
  kind: PrincipalKind;
  /** Stable identifier for the actor (user id, or api key system id). */
  id: string;
  email: string;
  role: string;
  name: string;
  /** Systems this credential may act on. `["*"]` for staff sessions. */
  allowedSystems: string[];
  /** Raw upstream response / session claims, for callers that need extra fields. */
  raw: Record<string, unknown>;
}

function pickString(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

// ── Signed tokens (staff sessions, 2FA challenges) ──────────────────────────
const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlToBytes = (s: string) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "==".slice((s.length + 2) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
async function hmac(data: string): Promise<Uint8Array | null> {
  const secret = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret) return null; // never sign or accept anything with an empty key
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

/** Sign `payload` into `<prefix><body>.<signature>`, valid for `ttlMs`. */
export async function signToken(prefix: string, payload: Record<string, unknown>, ttlMs: number): Promise<string> {
  const bodyB64 = b64url(new TextEncoder().encode(JSON.stringify({ ...payload, exp: Date.now() + ttlMs })));
  // The prefix is part of what is signed, so one kind of token can never be used as another.
  const sig = await hmac(`${prefix}${bodyB64}`);
  if (!sig) throw new Error("Signing key is not configured");
  return `${prefix}${bodyB64}.${b64url(sig)}`;
}

/** Verify a token made by signToken. Returns its claims, or null. */
export async function readSignedToken(prefix: string, token: unknown): Promise<Record<string, unknown> | null> {
  try {
    if (typeof token !== "string" || !token.startsWith(prefix)) return null;
    const [bodyB64, sigB64, extra] = token.slice(prefix.length).split(".");
    if (!bodyB64 || !sigB64 || extra !== undefined) return null;
    const actual = b64urlToBytes(sigB64);
    // Sessions issued before the prefix was signed used the bare body.
    const candidates = [await hmac(`${prefix}${bodyB64}`), prefix === SESSION_PREFIX ? await hmac(bodyB64) : null];
    let good = false;
    for (const expected of candidates) {
      if (!expected || actual.length !== expected.length) continue;
      let diff = 0;
      for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
      if (diff === 0) good = true;
    }
    if (!good) return null;
    const body = JSON.parse(new TextDecoder().decode(b64urlToBytes(bodyB64))) as Record<string, unknown>;
    if (typeof body.exp !== "number" || Date.now() > body.exp) return null;
    return body;
  } catch (_e) {
    return null;
  }
}

export const SESSION_PREFIX = "ses_local_";

// ── System API keys ─────────────────────────────────────────────────────────
type KeyInfo = { systemId: string; systemName: string; allowed: string[]; environment: "production" | "sandbox" };

/** Ask the gateway who a key belongs to. Null unless it says the key is valid. */
async function describeKey(apiKey: string, orgId: string, environment: string): Promise<KeyInfo | null> {
  try {
    const res = await fetch(CLIENTS_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: EXTERNAL_ANON_KEY,
        "x-api-key": apiKey,
        "x-org-id": orgId,
        "x-environment": environment,
      },
      body: JSON.stringify({ action: "verify-key" }),
    });
    const data = await res.json().catch(() => ({})) as Record<string, any>;
    // The gateway answers an unknown key with 200 { valid: false }.
    if (!res.ok || data?.valid !== true) return null;
    const systemId = pickString(data.system_id, data.systemId);
    if (!systemId) return null;
    const list = Array.isArray(data.allowed_systems) ? data.allowed_systems
      : Array.isArray(data.allowedSystemIds) ? data.allowedSystemIds : [];
    return {
      systemId,
      systemName: pickString(data.system_name, data.systemName, "System"),
      allowed: list.map((s: unknown) => String(s)),
      environment: normalizeEnvironment(data.environment),
    };
  } catch (e) {
    console.error("describeKey error:", e);
    return null;
  }
}

/** This app's own gateway key for an org + environment (never another org's). */
export function companyKey(orgId: string, environment: string): string {
  const sandbox = normalizeEnvironment(environment) === "sandbox";
  if (orgId === "stridekidz") return env(sandbox ? "AUTH_API_KEY_SK_SB" : "AUTH_API_KEY_SK_PROD");
  if (orgId === "otg_lab") {
    return env(sandbox ? "AUTH_API_KEY_OTG_SB" : "AUTH_API_KEY_OTG_PROD") ||
      env(sandbox ? "AUTH_API_KEY_SANDBOX" : "AUTH_API_KEY_PROD");
  }
  return "";
}

/** The gateway's id for this invoice system in the given org + environment. */
async function ownSystemId(orgId: string, environment: string): Promise<string> {
  const cacheKey = `${orgId}:${environment}`;
  const hit = ownSystemCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * CACHE_TTL_MS) return hit.id;
  const key = companyKey(orgId, environment);
  if (!key) return "";
  const info = await describeKey(key, orgId, environment);
  if (!info) return "";
  ownSystemCache.set(cacheKey, { at: Date.now(), id: info.systemId });
  return info.systemId;
}

async function verifyApiKey(apiKey: string, orgId: string, environment: string): Promise<Principal | null> {
  if (!/^(prod_|sb_)/.test(apiKey)) return null;
  // A sandbox key must never act on production data, and the reverse.
  if (environment === "production" ? !apiKey.startsWith("prod_") : !apiKey.startsWith("sb_")) {
    console.warn("verifyApiKey: key used against the wrong environment");
    return null;
  }
  const info = await describeKey(apiKey, orgId, environment);
  if (!info) {
    console.warn("verifyApiKey: gateway did not confirm the key");
    return null;
  }
  if (info.environment !== environment) {
    console.warn("verifyApiKey: key belongs to a different environment");
    return null;
  }
  // A key is only good here if the gateway lets it act on THIS invoice system.
  // A key made for something else is refused, however valid it is elsewhere.
  const own = await ownSystemId(orgId, environment);
  if (!own) {
    console.error("verifyApiKey: could not resolve this app's own system id; refusing key");
    return null;
  }
  if (info.systemId !== own && !info.allowed.includes(own)) {
    console.warn(`verifyApiKey: system ${info.systemId} (${info.systemName}) is not allowed to act on the invoice system`);
    return null;
  }
  return {
    kind: "api_key",
    id: info.systemId,
    email: "",
    role: "system",
    name: info.systemName,
    allowedSystems: info.allowed,
    raw: { system_id: info.systemId, system_name: info.systemName },
  };
}

// ── Staff sessions ──────────────────────────────────────────────────────────
async function verifySession(token: string, orgId: string, environment: string): Promise<Principal | null> {
  // Only sessions minted by our own login-proxy are accepted.
  const body = await readSignedToken(SESSION_PREFIX, token);
  if (!body) return null;
  const id = pickString(body.sub);
  if (!id) return null;
  // A session is issued for one organisation and one environment and is only
  // valid there. A session without both claims is not accepted at all.
  const tokenOrg = pickString(body.org);
  const tokenEnv = pickString(body.env);
  if (!tokenOrg || !tokenEnv || tokenOrg !== orgId || normalizeEnvironment(tokenEnv) !== environment) {
    console.warn("verifySession: session used outside its organisation or environment");
    return null;
  }
  return {
    kind: "session",
    id,
    email: pickString(body.email),
    role: pickString(body.role, "user"),
    name: pickString(body.name, body.email, id),
    allowedSystems: ["*"],
    raw: body,
  };
}

/**
 * Verify credentials on an inbound request.
 *
 * @param opts.orgId / opts.environment The org + environment the request acts
 *   on. Defaults to the x-org-id / x-environment headers. The credential must
 *   be valid for exactly this pair.
 * @param opts.sessionOnly Staff sign-in required; system API keys are refused.
 * @param opts.apiKeyOnly System API key required; staff sessions are refused.
 */
export async function authenticate(
  req: Request,
  opts: { orgId?: string; environment?: string; sessionOnly?: boolean; apiKeyOnly?: boolean } = {},
): Promise<Principal | null> {
  const orgId = (opts.orgId ?? req.headers.get("x-org-id") ?? "").trim();
  if (!(KNOWN_ORGS as readonly string[]).includes(orgId)) return null;
  // Exactly "production" or "sandbox" — the same value every function uses to
  // pick its database, so the check and the data can never disagree.
  const environment = (opts.environment ?? req.headers.get("x-environment") ?? "") || "production";
  if (environment !== "production" && environment !== "sandbox") return null;

  const apiKey = req.headers.get("x-api-key")?.trim();
  const sessionHeader =
    req.headers.get("x-app-jwt")?.trim() ||
    req.headers.get("x-session-token")?.trim() ||
    "";
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const session = sessionHeader || (bearer.startsWith(SESSION_PREFIX) ? bearer : "");

  const candidate = apiKey && !opts.sessionOnly
    ? { kind: "api_key" as const, value: apiKey }
    : session && !opts.apiKeyOnly
    ? { kind: "session" as const, value: session }
    : null;

  if (!candidate) return null;

  const cacheKey = `${candidate.kind}:${candidate.value}:${orgId}:${environment}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.principal;

  const principal = candidate.kind === "api_key"
    ? await verifyApiKey(candidate.value, orgId, environment)
    : await verifySession(candidate.value, orgId, environment);

  if (!principal) return null;
  cache.set(cacheKey, { at: Date.now(), principal });
  return principal;
}

export function unauthorizedResponse(
  corsHeaders: Record<string, string>,
  message = "Your session has expired. Please sign in again.",
): Response {
  return new Response(JSON.stringify({ error: message, code: "unauthorized" }), {
    status: 401,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function forbiddenResponse(
  corsHeaders: Record<string, string>,
  message = "You do not have permission to do this",
): Response {
  return new Response(JSON.stringify({ error: message, code: "forbidden" }), {
    status: 403,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
