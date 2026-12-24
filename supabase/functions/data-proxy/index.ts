import { neon } from "npm:@neondatabase/serverless";
import { authenticate, unauthorizedResponse } from "../_shared/auth.ts";
import { loadActor } from "../_shared/actor.ts";
import {
  canSeeInvoice, decideInvoiceUpdate, decideTableAccess, INVOICE_INSERT_COLUMNS,
  isSecretConfigKey, permissionsFor, SECRET_MASK, visibleConfigRows, type DataAction,
  linesNeedApproval,
} from "../_shared/access.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-api-key, x-app-jwt, x-session-token, x-client-info, apikey, content-type, x-environment, x-org-id, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const ORG_DB_MAP: Record<string, { prod: string; sb: string }> = {
  otg_lab: { prod: "DATABASE_URL_OTG_PROD", sb: "DATABASE_URL_OTG_SB" },
  stridekidz: { prod: "DATABASE_URL_SK_PROD", sb: "DATABASE_URL_SK_SB" },
};

function getDb(req: Request) {
  const env = req.headers.get("x-environment")?.trim() || "production";
  const isProd = env === "production";
  const org = req.headers.get("x-org-id") || "";
  const mapping = ORG_DB_MAP[org];

  let url: string | undefined;
  if (mapping) {
    url = Deno.env.get(isProd ? mapping.prod : mapping.sb);
  }
  if (!url) {
    url = isProd
      ? Deno.env.get("DATABASE_URL_PROD")
      : Deno.env.get("DATABASE_URL_DEV");
  }
  if (!url) {
    throw new Error(`No database connection configured for org="${org}" env="${env}"`);
  }
  return neon(url);
}

async function runQuery(sql: ReturnType<typeof neon>, query: string, params: unknown[]) {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await sql.query(query, params);
    } catch (e) {
      lastErr = e;
      const retryable = (e as any)?.["neon:retryable"] === true
        || /Control plane request failed|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String((e as any)?.message || e));
      if (!retryable) throw e;
      await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  throw lastErr;
}

const ALLOWED_TABLES = new Set([
  "invoices", "invoice_templates", "invoice_logs",
  "staff_centre_assignments", "user_approval_flags", "global_config",
  "activity_logs",
]);

function safeName(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid identifier: ${name}`);
  }
  return name;
}

const PG_ARRAY_COLUMNS = new Set([
  "tags", "centre_locations", "recipient_emails",
]);

function toPgValue(key: string, v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (Array.isArray(v)) {
    if (PG_ARRAY_COLUMNS.has(key)) {
      // Convert JS array to Postgres array literal: {a,b,c}
      return `{${v.map((item: unknown) => `"${String(item).replace(/"/g, '\\"')}"`).join(",")}}`;
    }
    return JSON.stringify(v);
  }
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

function sanitizeStr(s: string): string {
  return s
    .replace(/<[^>]*>/g, "")
    .replace(/javascript:/gi, "")
    .replace(/on\w+\s*=/gi, "")
    .trim();
}

function sanitizeValue(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === "string") return sanitizeStr(v);
  if (Array.isArray(v)) return v.map(sanitizeValue);
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = sanitizeValue(val);
    }
    return out;
  }
  return v;
}

function safeSelect(select: string): string {
  if (!select || select === "*") return "*";
  return select.split(",").map(s => safeName(s.trim())).join(", ");
}

function ok(data: unknown) {
  return new Response(JSON.stringify(data), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function err(status: number, message: string) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // 1. Must be a signed-in staff member of this org. System API keys are for
  //    the documented integration endpoints, not for raw table access.
  const claims = await authenticate(req, { sessionOnly: true });
  if (!claims) return unauthorizedResponse(corsHeaders);
  if (claims.kind !== "session") return err(403, "This endpoint is only available to signed-in staff");
  if (!ORG_DB_MAP[req.headers.get("x-org-id") || ""]) return err(400, "Unknown organisation");

  try {
    const sql = getDb(req);
    const body = await req.json();
    const { action, table } = body ?? {};

    if (typeof table !== "string" || !ALLOWED_TABLES.has(table)) {
      return err(400, `Invalid table: ${String(table)}`);
    }
    if (!["query", "insert", "update", "delete", "upsert"].includes(action)) {
      return err(400, `Unknown action "${String(action ?? "")}". Valid: query, insert, update, delete, upsert`);
    }

    const tbl = safeName(table);
    const filters: Record<string, unknown> =
      body.filters && typeof body.filters === "object" && !Array.isArray(body.filters) ? body.filters : {};
    const hasFilters = Object.keys(filters).length > 0;

    // 2. What this person may do is decided here, from the verified session
    //    and the staff table — never from anything the browser sends.
    const actor = await loadActor(sql as any, claims);
    const access = decideTableAccess(actor, table, action as DataAction, {
      hasFilters,
      clearAll: body.clearAll === true,
      conflictKey: typeof body.conflictKey === "string" ? body.conflictKey : undefined,
    });
    if (!access.ok) return err(403, access.reason);

    const project = (rows: Record<string, unknown>[], select: unknown) => {
      if (typeof select !== "string" || !select || select.trim() === "*") return rows;
      const cols = select.split(",").map((c) => safeName(c.trim()));
      return rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
    };

    // ── QUERY ──
    if (action === "query") {
      const { select = "*", orFilters, order, limit, maybeSingle } = body;
      // Row-level rules need the full row, so these tables are read whole and
      // trimmed to the requested columns afterwards.
      const rowScoped = table === "global_config" ||
        (table === "invoices" && !permissionsFor(actor).canViewAllInvoices);
      const sel = rowScoped ? "*" : safeSelect(select);
      const params: unknown[] = [];
      const conditions: string[] = [];

      for (const [key, value] of Object.entries(filters)) {
        params.push(value);
        conditions.push(`${safeName(key)} = $${params.length}`);
      }

      if (Array.isArray(orFilters) && orFilters.length > 0) {
        const orParts = orFilters.map((filterSet: Record<string, unknown>) => {
          const sub: string[] = [];
          for (const [key, value] of Object.entries(filterSet)) {
            params.push(value);
            sub.push(`${safeName(key)} = $${params.length}`);
          }
          return sub.length === 1 ? sub[0] : `(${sub.join(" AND ")})`;
        });
        conditions.push(`(${orParts.join(" OR ")})`);
      }

      let query = `SELECT ${sel} FROM ${tbl}`;
      if (conditions.length > 0) query += ` WHERE ${conditions.join(" AND ")}`;

      if (order) {
        query += ` ORDER BY ${safeName(order.column)} ${order.ascending === false ? "DESC" : "ASC"}`;
      }

      const max = maybeSingle ? 1 : (Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 0);
      if (!rowScoped && max > 0) {
        params.push(max);
        query += ` LIMIT $${params.length}`;
      }

      let rows = (await runQuery(sql, query, params)) as Record<string, unknown>[];
      if (table === "global_config") rows = visibleConfigRows(actor, rows);
      else if (rowScoped) rows = rows.filter((r) => canSeeInvoice(actor, r));
      if (rowScoped) {
        if (max > 0) rows = rows.slice(0, max);
        rows = project(rows, select);
      }
      return ok({ rows: maybeSingle ? (rows[0] || null) : rows });
    }

    // ── INSERT ──
    if (action === "insert") {
      const { row } = body;
      if (!row || typeof row !== "object" || Array.isArray(row)) return err(400, "Missing row data");

      // Strip tenant fields that no longer exist in NeonDB tables
      const { org_id: _o, environment: _e, ...cleanRow } = row;
      const sanitizedRow = sanitizeValue(cleanRow) as Record<string, unknown>;

      if (table === "invoice_logs" || table === "activity_logs") {
        // The audit trail always records who really did it.
        sanitizedRow.performed_by = actor.id;
        delete sanitizedRow.id;
        delete sanitizedRow.created_at;
      }

      if (table === "invoices") {
        for (const k of Object.keys(sanitizedRow)) {
          if (!INVOICE_INSERT_COLUMNS.has(k)) return err(400, `Field "${k}" cannot be set when creating an invoice`);
        }
        sanitizedRow.submitted_by_system_id = actor.id;

        // Whether approval is needed is decided here, not by the browser:
        // the person's own flag, then every line against the stored templates
        // and the free-text setting.
        let needsApproval = false;
        {
          const flagged = await runQuery(sql,
            `SELECT 1 FROM user_approval_flags WHERE requires_approval = true
               AND (system_id = $1 OR lower(user_name) = ANY($2::text[])) LIMIT 1`,
            [actor.id, actor.names]) as unknown[];
          needsApproval = flagged.length > 0;
        }
        if (!needsApproval) {
          const tpls = await runQuery(sql,
            `SELECT id::text AS id, format_string, requires_approval FROM invoice_templates`, []) as Record<string, unknown>[];
          const cfg = await runQuery(sql,
            `SELECT value FROM global_config WHERE key = 'freetext_requires_approval' LIMIT 1`, []) as Record<string, unknown>[];
          needsApproval = linesNeedApproval(
            sanitizedRow.line_items,
            tpls.map((t) => ({ id: String(t.id), format_string: String(t.format_string ?? ""), requires_approval: t.requires_approval === true })),
            String(cfg[0]?.value ?? "").trim() === "true",
          );
        }
        // The per-line template id is only for this decision; it is not stored.
        if (Array.isArray(sanitizedRow.line_items)) {
          sanitizedRow.line_items = (sanitizedRow.line_items as Record<string, unknown>[]).map((li) => {
            if (!li || typeof li !== "object") return li;
            const { template_id: _t, ...rest } = li;
            return rest;
          });
        }
        sanitizedRow.requires_approval = needsApproval;
        sanitizedRow.status = needsApproval ? "pending_approval" : "submitted";
      }

      const entries = Object.entries(sanitizedRow);
      const keys = entries.map(([k]) => safeName(k));
      const values = entries.map(([k, v]) => toPgValue(k, v));
      const placeholders = values.map((_, i) => `$${i + 1}`);

      const query = `INSERT INTO ${tbl} (${keys.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`;
      const rows = await runQuery(sql, query, values) as Record<string, unknown>[];
      const out = table === "global_config" ? visibleConfigRows(actor, rows) : rows;
      return ok({ row: out[0] });
    }

    // ── UPDATE ──
    if (action === "update") {
      const { updates } = body;
      if (!updates || typeof updates !== "object" || Array.isArray(updates)) return err(400, "Missing updates");

      const { org_id: _o2, environment: _e2, ...cleanUpdates } = updates;
      let sanitizedUpdates = sanitizeValue(cleanUpdates) as Record<string, unknown>;

      if (table === "invoices") {
        // One invoice at a time, and only the changes this person's role allows.
        const filterKeys = Object.keys(filters);
        if (filterKeys.length !== 1 || filterKeys[0] !== "id") return err(400, "Invoices can only be updated one at a time, by id");
        const current = await runQuery(sql, `SELECT * FROM invoices WHERE id = $1 LIMIT 1`, [filters.id]) as Record<string, unknown>[];
        if (current.length === 0) return err(404, "Invoice not found");
        const decision = decideInvoiceUpdate(actor, current[0], sanitizedUpdates);
        if (!decision.ok) return err(403, decision.reason);
        sanitizedUpdates = decision.updates;
      }

      if (table === "global_config") {
        // A masked secret coming back unchanged must not overwrite the real one.
        if (isSecretConfigKey(filters.key) && sanitizedUpdates.value === SECRET_MASK) delete sanitizedUpdates.value;
      }

      const params: unknown[] = [];
      const setClauses: string[] = [];

      for (const [key, value] of Object.entries(sanitizedUpdates)) {
        params.push(toPgValue(key, value));
        setClauses.push(`${safeName(key)} = $${params.length}`);
      }
      if (setClauses.length === 0) return ok({ rows: [] });

      const conditions: string[] = [];
      for (const [key, value] of Object.entries(filters)) {
        params.push(value);
        conditions.push(`${safeName(key)} = $${params.length}`);
      }
      if (conditions.length === 0) return err(400, "A filter is required for this change");

      const query = `UPDATE ${tbl} SET ${setClauses.join(", ")} WHERE ${conditions.join(" AND ")} RETURNING *`;
      const rows = await runQuery(sql, query, params) as Record<string, unknown>[];
      return ok({ rows: table === "global_config" ? visibleConfigRows(actor, rows) : rows });
    }

    // ── DELETE ──
    if (action === "delete") {
      const params: unknown[] = [];
      const conditions: string[] = [];

      for (const [key, value] of Object.entries(filters)) {
        params.push(value);
        conditions.push(`${safeName(key)} = $${params.length}`);
      }

      // Removing every row is only reached when decideTableAccess allowed an
      // explicit admin "clear all" on a table meant to be clearable.
      let query = `DELETE FROM ${tbl}`;
      if (conditions.length > 0) query += ` WHERE ${conditions.join(" AND ")}`;
      else if (body.clearAll !== true) return err(400, "A filter is required for this change");

      await runQuery(sql, query, params);
      return ok({ success: true });
    }

    // ── UPSERT ── (settings only, admins only — see decideTableAccess)
    if (action === "upsert") {
      const { row, conflictKey } = body;
      if (!row || typeof row !== "object" || Array.isArray(row) || !conflictKey) return err(400, "Missing row or conflictKey");

      const { org_id: _o3, environment: _e3, ...cleanRow } = row;
      const sanitizedRow = sanitizeValue(cleanRow) as Record<string, unknown>;

      // A masked secret coming back unchanged must not overwrite the real one.
      if (isSecretConfigKey(sanitizedRow.key) && sanitizedRow.value === SECRET_MASK) {
        return ok({ row: { key: sanitizedRow.key, value: SECRET_MASK } });
      }

      const entries = Object.entries(sanitizedRow);
      const keys = entries.map(([k]) => k);
      const vals = entries.map(([k, v]) => toPgValue(k, v));
      const safeCK = safeName(conflictKey);

      const colList = keys.map(k => safeName(k)).join(", ");
      const valList = vals.map((_, i) => `$${i + 1}`).join(", ");
      const updateList = keys
        .filter(k => k !== conflictKey)
        .map(k => `${safeName(k)} = EXCLUDED.${safeName(k)}`)
        .join(", ");

      const query = `INSERT INTO ${tbl} (${colList}) VALUES (${valList}) ON CONFLICT (${safeCK}) DO UPDATE SET ${updateList} RETURNING *`;
      const rows = await runQuery(sql, query, vals) as Record<string, unknown>[];
      return ok({ row: visibleConfigRows(actor, rows)[0] });
    }

    return err(400, "Unknown action");
  } catch (e) {
    console.error("data-proxy error:", e);
    return err(500, "Internal server error");
  }
});
