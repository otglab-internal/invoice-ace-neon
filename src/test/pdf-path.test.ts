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
