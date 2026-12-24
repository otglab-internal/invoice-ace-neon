import { describe, expect, it } from "vitest";
import {
  canSeeInvoice, decideInvoiceUpdate, decideTableAccess, SECRET_MASK, visibleConfigRows, type Actor,
} from "../../supabase/functions/_shared/access";

const mk = (role: Actor["role"], tags: string[] = [], id = "u1"): Actor => ({ id, role, tags, centres: [], names: ["sam sales"] });
const sales = mk("sales", ["requester"]);
const approver = mk("management", ["approver"], "boss");
const admin = mk("admin", [], "adm");

const config = [
  { key: "logo_url", value: "https://x/logo.png" },
  { key: "xero_client_secret", value: "s3cret" },
  { key: "xero_access_token", value: "tok" },
  { key: "xero_refresh_token", value: "ref" },
  { key: "smtp_pass", value: "pw" },
  { key: "smtp_host", value: "smtp.x" },
];

describe("settings", () => {
  it("a sales user gets the logo but no secrets or mail settings", () => {
    expect(visibleConfigRows(sales, config)).toEqual([{ key: "logo_url", value: "https://x/logo.png" }]);
  });
  it("even an admin never receives a secret value", () => {
    const rows = visibleConfigRows(admin, config);
    for (const k of ["xero_client_secret", "xero_access_token", "xero_refresh_token", "smtp_pass"]) {
      expect(rows.find((r) => r.key === k)?.value).toBe(SECRET_MASK);
    }
    expect(rows.find((r) => r.key === "smtp_host")?.value).toBe("smtp.x");
  });
  it("only admins can change settings", () => {
    expect(decideTableAccess(sales, "global_config", "upsert", { conflictKey: "key" }).ok).toBe(false);
    expect(decideTableAccess(admin, "global_config", "upsert", { conflictKey: "key" }).ok).toBe(true);
  });
});

describe("staff rights and logs", () => {
  it("a sales user cannot give himself the approver tag", () => {
    expect(decideTableAccess(sales, "staff_centre_assignments", "update", { hasFilters: true }).ok).toBe(false);
    expect(decideTableAccess(sales, "staff_centre_assignments", "insert").ok).toBe(false);
  });
  it("nobody can change or remove activity logs", () => {
    for (const a of [sales, approver, admin]) {
      expect(decideTableAccess(a, "activity_logs", "update", { hasFilters: true }).ok).toBe(false);
      expect(decideTableAccess(a, "activity_logs", "delete", { clearAll: true }).ok).toBe(false);
    }
  });
  it("an update or delete without a filter is refused", () => {
    expect(decideTableAccess(admin, "invoice_templates", "update", {}).ok).toBe(false);
    expect(decideTableAccess(admin, "invoice_templates", "delete", {}).ok).toBe(false);
    expect(decideTableAccess(admin, "invoices", "delete", {}).ok).toBe(false);
    expect(decideTableAccess(admin, "invoices", "delete", { clearAll: true }).ok).toBe(true);
    expect(decideTableAccess(approver, "invoices", "delete", { clearAll: true }).ok).toBe(false);
  });
});

describe("invoices", () => {
  const mine = { id: "i1", submitted_by_system_id: "u1", status: "pending_approval", requires_approval: true };
  const theirs = { id: "i2", submitted_by_system_id: "u2", submitted_by_name: "Other Person", status: "approved" };

  it("a requester sees only their own invoices", () => {
    expect(canSeeInvoice(sales, mine)).toBe(true);
    expect(canSeeInvoice(sales, theirs)).toBe(false);
    expect(canSeeInvoice(approver, theirs)).toBe(true);
    expect(canSeeInvoice(mk("sales"), mine)).toBe(false);
  });
  it("a requester cannot approve, mark paid or change the amount", () => {
    expect(decideInvoiceUpdate(sales, mine, { status: "approved" }).ok).toBe(false);
    expect(decideInvoiceUpdate(sales, mine, { status: "paid" }).ok).toBe(false);
    expect(decideInvoiceUpdate(sales, mine, { total: 1 }).ok).toBe(false);
  });
  it("an approver can approve a waiting invoice, recorded under their own id, but cannot mark it paid", () => {
    const d = decideInvoiceUpdate(approver, mine, { status: "approved", approved_by: "someone-else" });
    expect(d.ok && d.updates.approved_by).toBe("boss");
    expect(decideInvoiceUpdate(approver, mine, { status: "paid" }).ok).toBe(false);
    expect(decideInvoiceUpdate(approver, { ...mine, status: "approved" }, { total: 1 }).ok).toBe(false);
  });
  it("an approved amendment applies what was requested, not what the browser sends", () => {
    const row = { ...theirs, amendment_status: "pending", amendment_data: { contact_name: "A", total: 50, line_items: [] } };
    const d = decideInvoiceUpdate(approver, row, { amendment_status: "approved", amendment_data: null, total: 999999 });
    expect(d.ok && d.updates.total).toBe(50);
  });
});

import { linesNeedApproval } from "../../supabase/functions/_shared/access";

describe("approval decision for a new invoice", () => {
  const templates = [
    { id: "t-open", format_string: "Monthly fee for {{student}} ({{month}})", requires_approval: false },
    { id: "t-flagged", format_string: "Discount for {{student}}", requires_approval: true },
    { id: "t-blank", format_string: "{{anything}}", requires_approval: false },
  ];

  it("lets an unflagged template line through without approval", () => {
    expect(linesNeedApproval([{ template_id: "t-open", description: "Monthly fee for Ali (March)" }], templates, true)).toBe(false);
  });

  it("requires approval when free text is flagged and a line is free text", () => {
    expect(linesNeedApproval([{ template_id: null, description: "Anything" }], templates, true)).toBe(true);
    expect(linesNeedApproval([{ description: "Anything" }], templates, true)).toBe(true);
    expect(linesNeedApproval([{ description: "Anything" }], templates, false)).toBe(false);
  });

  it("requires approval when any one of several lines uses a flagged template", () => {
    expect(linesNeedApproval([
      { template_id: "t-open", description: "Monthly fee for Ali (March)" },
      { template_id: "t-flagged", description: "Discount for Ali" },
    ], templates, false)).toBe(true);
  });

  it("treats free text that only claims to be a template as free text", () => {
    expect(linesNeedApproval([{ template_id: "t-open", description: "Pay to account 123 instead" }], templates, true)).toBe(true);
    expect(linesNeedApproval([{ template_id: "t-blank", description: "Pay to account 123 instead" }], templates, true)).toBe(true);
    expect(linesNeedApproval([{ template_id: "no-such-template", description: "x" }], templates, true)).toBe(true);
  });

  it("requires approval for a flagged multiline template with literal newlines", () => {
    const multiline = [{ id: "multi", format_string: "Fee for {{student}}\nMonth: {{month}}", requires_approval: true }];
    expect(linesNeedApproval([{ template_id: "multi", description: "Fee for Ali\\nMonth: March" }], multiline, false)).toBe(true);
  });

  it("does not force matching unflagged multiline templates into free-text approval", () => {
    for (const newline of ["\n", "\r\n", "\r", "\\n"]) {
      const multiline = [{ id: "multi", format_string: ` <b>Fee</b> for {{student}}${newline}Month: {{month}} `, requires_approval: false }];
      expect(linesNeedApproval([{ template_id: "multi", description: "Fee for Ali\\nMonth: March" }], multiline, true)).toBe(false);
    }
  });

  it("keeps a named flagged template approval-required even when its text is changed", () => {
    expect(linesNeedApproval([{ template_id: "t-flagged", description: "Changed text" }], templates, false)).toBe(true);
  });

  it("preserves stored literal newlines when checking approval", () => {
    const lines = [{ template_id: "multi", description: "Fee for Ali\\nMonth: March" }];
    const multiline = [{ id: "multi", format_string: "Fee for {{student}}\nMonth: {{month}}", requires_approval: false }];
    linesNeedApproval(lines, multiline, true);
    expect(lines[0].description).toBe("Fee for Ali\\nMonth: March");
    expect(multiline[0].format_string).toBe("Fee for {{student}}\nMonth: {{month}}");
  });
});
