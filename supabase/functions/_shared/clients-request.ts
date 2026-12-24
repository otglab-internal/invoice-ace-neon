// What the clients proxy is willing to forward with the company's API key.
// Only what the app itself needs: look up and create clients and contacts.
export const ALLOWED_ORGS = ["otg_lab", "stridekidz"] as const;
export const ALLOWED_ENVIRONMENTS = ["production", "sandbox"] as const;
const ALLOWED_ACTIONS = ["read", "describe", "create"];
const ALLOWED_ENTITIES = ["clients", "contacts"];

export function checkClientsRequest(body: unknown): { ok: true } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Request body must be a JSON object" };
  const { action, entity, payload } = body as Record<string, unknown>;
  if (typeof action !== "string" || !ALLOWED_ACTIONS.includes(action)) {
    return { ok: false, error: `Action not allowed. Allowed: ${ALLOWED_ACTIONS.join(", ")}` };
  }
  if (typeof entity !== "string" || !ALLOWED_ENTITIES.includes(entity)) {
    return { ok: false, error: `Entity not allowed. Allowed: ${ALLOWED_ENTITIES.join(", ")}` };
  }
  if (payload !== undefined && (payload === null || typeof payload !== "object" || Array.isArray(payload))) {
    return { ok: false, error: "payload must be an object" };
  }
  return { ok: true };
}
