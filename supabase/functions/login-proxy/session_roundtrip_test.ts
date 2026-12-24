import { authenticate, signToken, SESSION_PREFIX } from "../_shared/auth.ts";

const req = (headers: Record<string, string>) => new Request("https://x.test", { method: "POST", headers });

Deno.test("a session minted at sign-in is accepted only in its own org and environment", async () => {
  const token = await signToken(SESSION_PREFIX, { sub: "u1", role: "admin", name: "A B", org: "otg_lab", env: "sandbox" }, 60_000);
  const ok = await authenticate(req({ "x-org-id": "otg_lab", "x-environment": "sandbox", "x-app-jwt": token }), { sessionOnly: true });
  if (ok?.id !== "u1" || ok.role !== "admin") throw new Error("own org + environment should be accepted");
  for (const h of [
    { "x-org-id": "otg_lab", "x-environment": "production" },
    { "x-org-id": "stridekidz", "x-environment": "sandbox" },
  ]) {
    if (await authenticate(req({ ...h, "x-app-jwt": token }))) throw new Error(`should be refused: ${JSON.stringify(h)}`);
  }
  if (await authenticate(req({ "x-org-id": "otg_lab", "x-environment": "sandbox", "x-app-jwt": token.slice(0, -2) + "xx" }))) {
    throw new Error("tampered signature should be refused");
  }
});
