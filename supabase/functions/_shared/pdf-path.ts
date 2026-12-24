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
