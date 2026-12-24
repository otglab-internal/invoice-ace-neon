import { describe, expect, it } from "vitest";
import { isSafePdfPath } from "../../supabase/functions/_shared/pdf-path";

describe("PDF download paths", () => {
  it("accepts invoice and receipt PDF keys", () => {
    expect(isSafePdfPath("invoices/3f2a-11.pdf")).toBe(true);
    expect(isSafePdfPath("receipts/3f2a-11/consolidated.pdf")).toBe(true);
    expect(isSafePdfPath("receipts/3f2a-11.pdf")).toBe(true);
  });

  it("refuses the bucket root, traversal and non-PDF keys", () => {
    for (const p of [".", "", "/", "..", "../other-bucket/a.pdf", "invoices/../../x.pdf", "invoices//a.pdf",
      "/invoices/a.pdf", "invoices/a.pdf?list-type=2", "invoices/a.txt", "invoices/%2e%2e/a.pdf", null, ["invoices/a.pdf"]]) {
      expect(isSafePdfPath(p)).toBe(false);
    }
  });
});

import { isInvoiceId, isInvoiceNumber, looksLikePdf } from "../../supabase/functions/_shared/pdf-path";

describe("PDF upload checks", () => {
  it("accepts only a plain invoice id, never a path", () => {
    expect(isInvoiceId("3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b")).toBe(true);
    expect(isInvoiceId("../receipts/3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b/consolidated")).toBe(false);
    expect(isInvoiceId("3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b/../x")).toBe(false);
    expect(isInvoiceId("")).toBe(false);
  });

  it("accepts a normal invoice number and refuses markup", () => {
    expect(isInvoiceNumber("INV-0064")).toBe(true);
    expect(isInvoiceNumber("<script>alert(1)</script>")).toBe(false);
    expect(isInvoiceNumber("x".repeat(60))).toBe(false);
  });

  it("refuses a file that is not a PDF", () => {
    expect(looksLikePdf(new TextEncoder().encode("%PDF-1.7 ..."))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode("<html>"))).toBe(false);
  });
});
