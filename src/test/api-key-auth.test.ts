import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticate } from "../../supabase/functions/_shared/auth";

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const request = (headers: Record<string, string>) =>
  new Request("https://example.test/functions/v1/invoices", { method: "POST", headers });

afterEach(() => vi.unstubAllGlobals());

describe("system API key check", () => {
  it("rejects a request with no API key or session", async () => {
    vi.stubGlobal("fetch", vi.fn());
    expect(await authenticate(request({ "x-org-id": "otg_lab" }))).toBeNull();
  });

  it("rejects a made-up key the gateway reports as invalid, even on a 200 reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { valid: false, reason: "invalid_key" })));
    const p = await authenticate(request({ "x-api-key": "prod_madeup", "x-org-id": "otg_lab", "x-environment": "production" }));
    expect(p).toBeNull();
  });

  it("rejects a sandbox key on production without asking the gateway", async () => {
    const fetchMock = vi.fn(async () => reply(200, { valid: true, systemId: "CRM" }));
    vi.stubGlobal("fetch", fetchMock);
    const p = await authenticate(request({ "x-api-key": "sb_realkey", "x-org-id": "otg_lab", "x-environment": "production" }));
    expect(p).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a key the gateway confirms, for the org named by the caller", async () => {
    const fetchMock = vi.fn(async () => reply(200, { valid: true, systemId: "CRM", allowedSystemIds: ["CRM"] }));
    vi.stubGlobal("fetch", fetchMock);
    const p = await authenticate(request({ "x-api-key": "prod_goodkey", "x-environment": "production" }), { orgId: "stridekidz" });
    expect(p?.id).toBe("CRM");
    const sent = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(sent["x-org-id"]).toBe("stridekidz");
  });
});
