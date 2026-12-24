import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticate, signToken, SESSION_PREFIX } from "../../supabase/functions/_shared/auth";

const INVOICE_SYSTEM = "invoice-system-id";
const OWN_KEY = "prod_company_own_key";

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const request = (headers: Record<string, string>) =>
  new Request("https://example.test/functions/v1/invoices", { method: "POST", headers });

// The gateway: answers for this app's own key and for whatever caller keys a test registers.
const gateway = (keys: Record<string, unknown>) =>
  vi.fn(async (_url: string, init: RequestInit) => {
    const key = (init.headers as Record<string, string>)["x-api-key"];
    if (key === OWN_KEY) {
      return reply(200, { valid: true, system_id: INVOICE_SYSTEM, system_name: "Invoices", environment: "production", allowed_systems: [INVOICE_SYSTEM] });
    }
    return reply(200, keys[key] ?? { valid: false });
  });

beforeEach(() => {
  const secrets: Record<string, string> = {
    SUPABASE_SERVICE_ROLE_KEY: "test-signing-secret",
    AUTH_API_KEY_PROD: OWN_KEY,
    AUTH_API_KEY_SK_PROD: OWN_KEY,
  };
  vi.stubGlobal("Deno", { env: { get: (name: string) => secrets[name] } });
});
afterEach(() => vi.unstubAllGlobals());

const prod = { "x-org-id": "otg_lab", "x-environment": "production" };

describe("system API key check", () => {
  it("rejects a request with no API key or session", async () => {
    vi.stubGlobal("fetch", vi.fn());
    expect(await authenticate(request(prod))).toBeNull();
  });

  it("rejects a made-up key the gateway reports as invalid, even on a 200 reply", async () => {
    vi.stubGlobal("fetch", gateway({}));
    expect(await authenticate(request({ ...prod, "x-api-key": "prod_madeup" }))).toBeNull();
  });

  it("rejects a sandbox key on production without asking the gateway", async () => {
    const fetchMock = gateway({});
    vi.stubGlobal("fetch", fetchMock);
    expect(await authenticate(request({ ...prod, "x-api-key": "sb_realkey" }))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a key the gateway allows to act on the invoice system, for the org named by the caller", async () => {
    const fetchMock = gateway({ prod_crm: { valid: true, system_id: "CRM", system_name: "CRM", environment: "production", allowed_systems: ["CRM", INVOICE_SYSTEM] } });
    vi.stubGlobal("fetch", fetchMock);
    const p = await authenticate(request({ "x-api-key": "prod_crm", "x-environment": "production" }), { orgId: "stridekidz" });
    expect(p?.id).toBe("CRM");
    const sent = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(sent["x-org-id"]).toBe("stridekidz");
  });

  it("rejects a valid gateway key that was made for another system", async () => {
    vi.stubGlobal("fetch", gateway({ prod_other: { valid: true, system_id: "HR", system_name: "HR", environment: "production", allowed_systems: ["HR"] } }));
    expect(await authenticate(request({ ...prod, "x-api-key": "prod_other" }))).toBeNull();
  });

  it("rejects a key the gateway only answers with 'not allowed for entity'", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) =>
      (init.headers as Record<string, string>)["x-api-key"] === OWN_KEY
        ? reply(200, { valid: true, system_id: INVOICE_SYSTEM, environment: "production", allowed_systems: [INVOICE_SYSTEM] })
        : reply(403, { error: "Describe not allowed for entity 'clients'" })));
    expect(await authenticate(request({ ...prod, "x-api-key": "prod_scoped" }))).toBeNull();
  });

  it("refuses any API key where a staff sign-in is required", async () => {
    vi.stubGlobal("fetch", gateway({ prod_crm2: { valid: true, system_id: "CRM", environment: "production", allowed_systems: [INVOICE_SYSTEM] } }));
    expect(await authenticate(request({ ...prod, "x-api-key": "prod_crm2" }), { sessionOnly: true })).toBeNull();
  });
});

describe("staff session check", () => {
  const session = (claims: Record<string, unknown>) =>
    signToken(SESSION_PREFIX, { sub: "user-1", role: "sales", ...claims }, 60_000);

  it("accepts a session in the organisation and environment it was issued for", async () => {
    const token = await session({ org: "otg_lab", env: "production" });
    expect((await authenticate(request({ ...prod, "x-app-jwt": token })))?.id).toBe("user-1");
  });

  it("rejects a session sent with the other company's org", async () => {
    const token = await session({ org: "otg_lab", env: "production" });
    expect(await authenticate(request({ "x-org-id": "stridekidz", "x-environment": "production", "x-app-jwt": token }))).toBeNull();
    // ...also when the other org is named in the body/address instead of the header
    expect(await authenticate(request({ ...prod, "x-app-jwt": token }), { orgId: "stridekidz" })).toBeNull();
  });

  it("rejects a sandbox session sent with x-environment: production", async () => {
    const token = await session({ org: "otg_lab", env: "sandbox" });
    expect(await authenticate(request({ ...prod, "x-app-jwt": token }))).toBeNull();
    expect((await authenticate(request({ "x-org-id": "otg_lab", "x-environment": "sandbox", "x-app-jwt": token })))?.id).toBe("user-1");
  });

  it("rejects a session that does not say which organisation and environment it is for", async () => {
    expect(await authenticate(request({ ...prod, "x-app-jwt": await session({ org: "otg_lab" }) }))).toBeNull();
    expect(await authenticate(request({ ...prod, "x-app-jwt": await session({ env: "production" }) }))).toBeNull();
  });

  it("rejects a session whose contents were changed after signing", async () => {
    const token = await session({ org: "otg_lab", env: "production" });
    const [body, sig] = token.slice(SESSION_PREFIX.length).split(".");
    const forged = btoa(JSON.stringify({ sub: "user-1", role: "admin", org: "otg_lab", env: "production", exp: Date.now() + 60_000 })).replace(/=+$/, "");
    expect(body).not.toBe(forged);
    expect(await authenticate(request({ ...prod, "x-app-jwt": `${SESSION_PREFIX}${forged}.${sig}` }))).toBeNull();
  });

  it("refuses a staff session where a system API key is required", async () => {
    const token = await session({ org: "otg_lab", env: "production" });
    expect(await authenticate(request({ ...prod, "x-app-jwt": token }), { apiKeyOnly: true })).toBeNull();
  });
});
