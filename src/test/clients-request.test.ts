import { describe, expect, it } from "vitest";
import { checkClientsRequest } from "../../supabase/functions/_shared/clients-request";

describe("clients proxy request allowlist", () => {
  it("allows the lookups and creates the Create Invoice page makes", () => {
    expect(checkClientsRequest({ action: "read", entity: "clients", payload: { limit: 1000 } }).ok).toBe(true);
    expect(checkClientsRequest({ action: "describe", entity: "contacts" }).ok).toBe(true);
    expect(checkClientsRequest({ action: "create", entity: "contacts", payload: { data: {}, parent_id: "x" } }).ok).toBe(true);
  });

  it("refuses other actions, other entities and malformed bodies", () => {
    expect(checkClientsRequest({ action: "update", entity: "clients" }).ok).toBe(false);
    expect(checkClientsRequest({ action: "delete", entity: "clients" }).ok).toBe(false);
    expect(checkClientsRequest({ action: "read", entity: "users" }).ok).toBe(false);
    expect(checkClientsRequest({ action: ["read"], entity: "clients" }).ok).toBe(false);
    expect(checkClientsRequest("read").ok).toBe(false);
    expect(checkClientsRequest(null).ok).toBe(false);
  });
});
