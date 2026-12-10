/**
 * Filenames are user input. We keep a cleaned display name and derive the
 * logical identity key from it. Neither is ever used as a filesystem path.
 */
export function cleanDisplayName(raw: string): string {
  // Keep only the last path segment (browsers on Windows may send "C:\\x\\y.pdf").
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "") // control + bidi tricks
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, ""); // no hidden-file names
  return cleaned.slice(0, 200);
}

/** Identity key: "Q3 Report.PDF" and "q3  report.pdf" are the same logical document. */
export function normalizeName(displayName: string): string {
  return displayName.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function extensionOf(name: string): string {
  const m = /\.([a-z0-9]{1,10})$/i.exec(name);
  return m ? m[1]!.toLowerCase() : "";
}
