import type { Principal } from "./auth.ts";
import { normalizeRole, type Actor } from "./access.ts";

type Sql = { query: (q: string, params?: unknown[]) => Promise<any> };

/**
 * Who is calling, as the SERVER knows them: role from the verified session,
 * tags and centres from the staff table. Nothing here comes from the request body.
 */
export async function loadActor(sql: Sql, principal: Principal): Promise<Actor> {
  const names = new Set<string>();
  const sessionName = String((principal.raw as any)?.name ?? "").trim().toLowerCase();
  if (sessionName) names.add(sessionName);
  if (principal.name && !principal.name.includes("@")) names.add(principal.name.trim().toLowerCase());

  let tags: string[] = [];
  let centres: string[] = [];
  try {
    const rows = await sql.query(
      `SELECT user_name, tags, centre_locations FROM staff_centre_assignments WHERE system_id = $1 LIMIT 1`,
      [principal.id],
    );
    const row = Array.isArray(rows) ? rows[0] : rows?.rows?.[0];
    if (row) {
      tags = (Array.isArray(row.tags) ? row.tags : []).filter((t: unknown) => t === "requester" || t === "approver");
      centres = Array.isArray(row.centre_locations) ? row.centre_locations : [];
      const n = String(row.user_name ?? "").trim().toLowerCase();
      if (n) names.add(n);
    }
  } catch (e) {
    console.warn("loadActor: staff lookup failed:", e);
  }
  return { id: principal.id, role: normalizeRole(principal.role), tags, centres, names: [...names] };
}
