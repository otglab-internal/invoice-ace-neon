// Server-side access rules. The browser's src/lib/permissions.ts only decides
// what to SHOW; this file decides what a signed-in person may actually read or
// change. Keep the two in step.

export type AppRole = "sales" | "centre" | "management" | "admin";

export interface Actor {
  id: string;
  role: AppRole;
  tags: string[];
  centres: string[];
  /** Lower-cased names this person is known by (staff record, session). */
  names: string[];
}

export function normalizeRole(raw: unknown): AppRole {
  const lower = String(raw ?? "").trim().toLowerCase();
  if (lower === "admin") return "admin";
  if (lower === "management") return "management";
  if (lower === "centre" || lower === "center") return "centre";
  return "sales";
}

export function permissionsFor(actor: Actor) {
  const isRequester = actor.tags.includes("requester");
  const isApprover = actor.tags.includes("approver");
  const isAdmin = actor.role === "admin";
  const isManagement = actor.role === "management";
  return {
    isAdmin,
    isRequester,
    isApprover,
    canCreateInvoice: isRequester,
    canViewInvoices: isAdmin || isManagement || isRequester || isApprover,
    canViewAllInvoices: isAdmin || isManagement || (isApprover && actor.role !== "centre"),
    canManageStaff: isAdmin || isManagement,
  };
}

// ── Settings (global_config) ────────────────────────────────────────────────
export const SECRET_MASK = "••••••••";
const PUBLIC_CONFIG_KEYS = new Set([
  "currency", "freetext_requires_approval", "xero_visible_accounts",
  "logo_url", "favicon_url", "company_name", "company_ssm", "company_address",
]);

export function isSecretConfigKey(key: unknown): boolean {
  return /(secret|token|pass|password|api_key|private_key)$/i.test(String(key ?? ""));
}

/** What a caller gets back from the settings table: never a secret value. */
export function visibleConfigRows(actor: Actor, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const admin = actor.role === "admin";
  return rows
    .filter((r) => admin || PUBLIC_CONFIG_KEYS.has(String(r.key)))
    .map((r) => (isSecretConfigKey(r.key) ? { ...r, value: r.value ? SECRET_MASK : "" } : r));
}

// ── Invoices ────────────────────────────────────────────────────────────────
function invoiceCentres(row: Record<string, unknown>): string[] {
  const items = Array.isArray(row.line_items) ? row.line_items : [];
  return items.map((li: any) => li?.center).filter((c: unknown): c is string => typeof c === "string" && !!c);
}

function isOwnInvoice(actor: Actor, row: Record<string, unknown>): boolean {
  if (actor.id && row.submitted_by_system_id === actor.id) return true;
  const name = String(row.submitted_by_name ?? "").trim().toLowerCase();
  return !!name && actor.names.includes(name);
}

export function canSeeInvoice(actor: Actor, row: Record<string, unknown>): boolean {
  const p = permissionsFor(actor);
  if (!p.canViewInvoices) return false;
  if (p.canViewAllInvoices) return true;
  if (isOwnInvoice(actor, row)) return true;
  if (p.isApprover) {
    // Centre approver: invoices waiting for a decision, plus their centres.
    if (row.requires_approval === true || row.amendment_status === "pending") return true;
    const centres = invoiceCentres(row);
    return centres.some((c) => actor.centres.includes(c));
  }
  return false;
}

export const INVOICE_INSERT_COLUMNS = new Set([
  "contact_id", "contact_name", "invoice_date", "reference", "line_items", "total", "currency",
  "submitted_by_system_id", "submitted_by_name", "submitted_by_email", "requires_approval", "status",
  "template_id", "send_to_client", "due_days", "recipient_emails", "contact_persons",
]);

const AMEND_REQUEST_COLS = ["amendment_status", "amendment_data", "amendment_requested_by", "amendment_requested_by_name", "amendment_requested_at", "amendment_note"];
const DECISION_COLS = ["status", "approval_note", "approved_by", "approved_at"];
const EDIT_COLS = ["contact_name", "reference", "line_items", "total"];
const AMEND_DECISION_COLS = ["amendment_status", "amendment_data", "contact_name", "contact_id", "reference", "line_items", "total"];

const onlyKeys = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k));

export type UpdateDecision =
  | { ok: true; updates: Record<string, unknown> }
  | { ok: false; reason: string };

/**
 * The only changes a signed-in person may make to an invoice through the
 * generic data route. Anything else (paid status, amounts on an approved
 * invoice, Xero ids, PDFs…) is refused.
 */
export function decideInvoiceUpdate(
  actor: Actor,
  row: Record<string, unknown>,
  updates: Record<string, unknown>,
): UpdateDecision {
  const p = permissionsFor(actor);
  const keys = Object.keys(updates);
  if (keys.length === 0) return { ok: false, reason: "Nothing to update" };
  if (!canSeeInvoice(actor, row)) return { ok: false, reason: "You do not have access to this invoice" };

  // 1. Requester asks for an amendment.
  if (updates.amendment_status === "pending" && onlyKeys(updates, AMEND_REQUEST_COLS)) {
    if (!p.isRequester) return { ok: false, reason: "Only requesters can request an amendment" };
    if (!["approved", "submitted", "pushed"].includes(String(row.status))) return { ok: false, reason: "This invoice cannot be amended" };
    if (row.amendment_status === "pending") return { ok: false, reason: "An amendment is already pending" };
    return { ok: true, updates: { ...updates, amendment_requested_by: actor.id } };
  }

  if (!p.isApprover) return { ok: false, reason: "Only approvers can change this invoice" };

  // 2. Approver approves or rejects a waiting invoice.
  if ("status" in updates && onlyKeys(updates, DECISION_COLS)) {
    if (updates.status !== "approved" && updates.status !== "rejected") return { ok: false, reason: "Status can only be set to approved or rejected" };
    if (row.status !== "pending_approval") return { ok: false, reason: "This invoice is not waiting for approval" };
    return { ok: true, updates: { ...updates, approved_by: actor.id } };
  }

  // 3. Approver corrects a waiting invoice before deciding.
  if (onlyKeys(updates, EDIT_COLS)) {
    if (row.status !== "pending_approval") return { ok: false, reason: "Only invoices waiting for approval can be edited" };
    return { ok: true, updates };
  }

  // 4. Approver decides a pending amendment.
  if ("amendment_status" in updates && onlyKeys(updates, AMEND_DECISION_COLS)) {
    if (row.amendment_status !== "pending") return { ok: false, reason: "No amendment is pending on this invoice" };
    if (updates.amendment_status === "rejected") {
      return { ok: true, updates: { amendment_status: "rejected", amendment_data: null } };
    }
    if (updates.amendment_status === "approved") {
      // Apply what the requester actually asked for, as stored — not what the browser sends.
      const a = (row.amendment_data ?? null) as Record<string, unknown> | null;
      if (!a || typeof a !== "object") return { ok: false, reason: "Amendment data is missing" };
      return {
        ok: true,
        updates: {
          contact_name: a.contact_name ?? row.contact_name,
          contact_id: a.contact_id ?? row.contact_id ?? null,
          reference: a.reference ?? "",
          line_items: a.line_items ?? row.line_items,
          total: a.total ?? row.total,
          amendment_status: "approved",
          amendment_data: null,
        },
      };
    }
  }

  return { ok: false, reason: "This change is not allowed" };
}

// ── Table-level rules for the generic data route ────────────────────────────
export type DataAction = "query" | "insert" | "update" | "delete" | "upsert";
const CLEARABLE_TABLES = new Set(["invoices", "invoice_logs", "user_approval_flags"]);

export function decideTableAccess(
  actor: Actor,
  table: string,
  action: DataAction,
  opts: { hasFilters?: boolean; clearAll?: boolean; conflictKey?: string } = {},
): { ok: true } | { ok: false; reason: string } {
  const p = permissionsFor(actor);
  const deny = (reason = "You do not have permission to do this") => ({ ok: false as const, reason });
  const allow = { ok: true as const };
  const needsFilters = () => (opts.hasFilters ? allow : deny("A filter is required for this change"));

  switch (table) {
    case "global_config":
      if (action === "query") return allow; // rows are filtered and secrets masked afterwards
      if (!p.isAdmin) return deny();
      if (action === "upsert") return opts.conflictKey === "key" ? allow : deny("Invalid conflict key");
      if (action === "insert") return allow;
      return needsFilters();

    case "invoice_templates":
    case "user_approval_flags":
      if (action === "query") return allow;
      if (!p.isAdmin) return deny();
      if (action === "insert") return allow;
      if (action === "upsert") return deny();
      if (action === "delete" && !opts.hasFilters) {
        return table === "user_approval_flags" && opts.clearAll ? allow : deny("A filter is required for this change");
      }
      return needsFilters();

    case "staff_centre_assignments":
      if (action === "query") return allow;
      if (action === "insert" || action === "update") return p.canManageStaff ? (action === "insert" ? allow : needsFilters()) : deny();
      if (action === "delete") return p.isAdmin ? needsFilters() : deny();
      return deny();

    case "invoice_logs":
    case "activity_logs":
      if (action === "query") return p.isAdmin || p.isApprover ? allow : deny();
      if (action === "insert") return allow; // performed_by is forced to the caller
      if (action === "delete" && table === "invoice_logs" && p.isAdmin && !opts.hasFilters && opts.clearAll) return allow;
      return deny("Log entries cannot be changed or removed");

    case "invoices":
      if (action === "query") return p.canViewInvoices ? allow : deny();
      if (action === "insert") return p.canCreateInvoice ? allow : deny("Only requesters can create invoices");
      if (action === "update") return allow; // decided per row by decideInvoiceUpdate
      if (action === "delete") return p.isAdmin && !opts.hasFilters && opts.clearAll && CLEARABLE_TABLES.has(table) ? allow : deny();
      return deny();
  }
  return deny();
}

// ── Does a new invoice need approval? ───────────────────────────────────────
export interface ApprovalTemplate { id: string; format_string: string; requires_approval: boolean }

/** Compare the persisted sanitised description and raw template without mutating either. */
function canonicalTemplateText(value: string): string {
  return value.replace(/<[^>]*>/g, "")
    .replace(/javascript:/gi, "")
    .replace(/on\w+\s*=/gi, "")
    .replace(/\r\n|\r|\n/g, "\\n")
    .trim();
}

/** True when `description` is what `format` produces for some field values. */
function fitsTemplate(description: string, format: string): boolean {
  description = canonicalTemplateText(description);
  format = canonicalTemplateText(format);
  const parts = format.split(/\{\{[^{}]*\}\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // A template that is nothing but placeholders is free text in disguise.
  if (parts.every((p) => p.trim() === "")) return false;
  return new RegExp(`^${parts.join("[\\s\\S]*")}$`).test(description);
}

/**
 * Decided on the server from the stored templates and settings. Each line
 * names the template it was built from; a line with no template, an unknown
 * template, or text that does not fit its template counts as free text.
 * A named approval-required template always requires approval, even if edited.
 */
export function linesNeedApproval(
  lineItems: unknown,
  templates: ApprovalTemplate[],
  freeTextNeedsApproval: boolean,
): boolean {
  const lines = Array.isArray(lineItems) ? lineItems : [];
  if (lines.length === 0) return freeTextNeedsApproval;
  for (const li of lines as Record<string, unknown>[]) {
    const tpl = templates.find((t) => t.id === String(li?.template_id ?? ""));
    if (tpl?.requires_approval) return true;
    const description = String(li?.description ?? "").trim();
    const isTemplateLine = !!tpl && fitsTemplate(description, String(tpl.format_string ?? "").trim());
    if (isTemplateLine ? tpl!.requires_approval : freeTextNeedsApproval) return true;
  }
  return false;
}
