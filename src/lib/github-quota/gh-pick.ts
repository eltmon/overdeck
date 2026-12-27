/**
 * PAN-7439: helpers for `RunGhOptions.pick`, which gives the text that a `--jq` program gave. Like the jq in `gh`,
 * they print one result per line, a text as it is, an object with its keys in order, and a missing field as null.
 */
export type GhPick = (json: unknown) => string;

export function printLines(results: readonly unknown[]): string {
  return results.map((result) => `${typeof result === 'string' ? result : JSON.stringify(result)}\n`).join('');
}

/** jq's `{a, b}`. */
export function take(row: object, ...names: string[]): Record<string, unknown> {
  return Object.fromEntries(names.sort().map((name) => [name, (row as Record<string, unknown>)[name] ?? null]));
}

/** The rows of every page, from `--paginate --slurp`. */
export function rowsOf<T>(json: unknown): T[] {
  return (json as T[][]).flat();
}
