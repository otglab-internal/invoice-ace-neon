// A storage key we are willing to sign a download link for: a plain PDF file
// key, no traversal, no bucket root, no query tricks. Ownership (does this key
// belong to an invoice of the caller's org + environment?) is checked
// separately against the tenant database.
export function isSafePdfPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  if (path.length < 5 || path.length > 300) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.\-/()]*\.pdf$/i.test(path)) return false;
  const segments = path.split("/");
  return segments.every((s) => s !== "" && s !== "." && s !== ".." && !s.startsWith(".."));
}

/** An invoice id as stored in the database: a UUID and nothing else. */
export function isInvoiceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** An invoice number such as INV-0064: short, printable, no markup. */
export function isInvoiceNumber(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._\/-]{0,39}$/.test(value);
}

/** True when the bytes start like a PDF file. */
export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}
