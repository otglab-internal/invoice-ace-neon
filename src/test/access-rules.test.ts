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
