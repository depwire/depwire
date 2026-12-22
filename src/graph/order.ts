/**
 * Ordering and text formatting for output. Nothing here may depend on the
 * computer's language or time zone (recon/DETERMINISM-CONTRACT.md, release A),
 * so localeCompare, toLocaleString and local-time date methods are not used.
 */

/** Unicode scalar ordering, independent of locale and UTF-16 surrogate order. */
export function compareCanonical(a: string, b: string): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    // Surrogates encode code points above U+FFFF, so they sort after U+E000-U+FFFF.
    const xSurrogate = x >= 0xd800 && x <= 0xdfff;
    const ySurrogate = y >= 0xd800 && y <= 0xdfff;
    if (xSurrogate !== ySurrogate) return xSurrogate ? 1 : -1;
    return x - y;
  }
  return a.length - b.length;
}

/** Order for anything found at a place in a file. */
export function compareLocation(
  a: { filePath: string; startLine: number; id: string },
  b: { filePath: string; startLine: number; id: string },
): number {
  return compareCanonical(a.filePath, b.filePath) || a.startLine - b.startLine || compareCanonical(a.id, b.id);
}

/** Highest count first; equal counts by name. For `[name, count]` entries. */
export function compareCounts(a: [string, number], b: [string, number]): number {
  return b[1] - a[1] || compareCanonical(a[0], b[0]);
}

/** Search results: exact name, then prefix, then alphabetical without regard to case. */
export function compareSearchResults(query: string) {
  const wanted = query.toLowerCase();
  const rank = (name: string) => (name === wanted ? 0 : name.startsWith(wanted) ? 1 : 2);
  return (
    a: { name: string; filePath: string; startLine: number; id: string },
    b: { name: string; filePath: string; startLine: number; id: string },
  ): number => {
    const aName = a.name.toLowerCase();
    const bName = b.name.toLowerCase();
    return rank(aName) - rank(bName)
      || compareCanonical(aName, bName)
      || compareCanonical(a.name, b.name)
      || compareLocation(a, b);
  };
}

/** 6684 -> "6,684". At most three decimals, on every computer. */
export function formatNumber(n: number | undefined): string {
  const value = n ?? 0;
  if (!Number.isFinite(value)) return String(value);
  const [whole, fraction] = String(Number(value.toFixed(3))).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ',');
  return fraction ? `${grouped}.${fraction}` : grouped;
}

/** The UTC calendar day of a date, as YYYY-MM-DD. */
export function formatUtcDate(date: string | Date): string {
  return new Date(date).toISOString().slice(0, 10);
}
