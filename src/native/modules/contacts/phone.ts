// Pure phone-number helpers, mirrored by the Swift helper (normalizePhone / phonesMatch in Contacts.swift).

/** Digits only; a leading "+" is kept. "+1 (555) 0100" -> "+15550100". */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/[^0-9]/g, "");
  return (raw.trim().startsWith("+") ? "+" : "") + digits;
}

function comparable(raw: string): string {
  return raw.replace(/[^0-9]/g, "").replace(/^0+/, "");
}

/** Two numbers match when one is a suffix of the other (tolerates country code and trunk prefix), min 4 digits. */
export function phonesMatch(a: string, b: string): boolean {
  const x = comparable(a);
  const y = comparable(b);
  if (x.length < 4 || y.length < 4) return false;
  return x.endsWith(y) || y.endsWith(x);
}
