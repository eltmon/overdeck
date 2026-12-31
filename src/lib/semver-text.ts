/** Version numbers in the text that programs print. A leaf: it imports nothing. */

/** Numeric `a - b` over the first three dot-separated fields. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10));
  const pb = b.split('.').map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const da = Number.isFinite(pa[i]) ? (pa[i] as number) : 0;
    const db = Number.isFinite(pb[i]) ? (pb[i] as number) : 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** The first `X.Y.Z` in a version banner (`herdr 0.9.1` → `0.9.1`), or null. */
export function extractSemver(text: string | null | undefined): string | null {
  const match = text?.match(/(\d+\.\d+\.\d+)/);
  return match?.[1] ?? null;
}
