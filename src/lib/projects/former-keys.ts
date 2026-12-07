/**
 * PAN-6230 FR-2: `former_keys` is the list of registration keys a project had
 * before `pan project rename-key`. It is read structurally here and never
 * added to `ProjectConfig` (src/lib/projects.ts is at its size cap); writers
 * that spread whole entries keep it because the registry is parsed raw.
 */

/** The `former_keys` of one projects.yaml entry: its string items, or [] when absent or malformed. */
export function formerKeysOf(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const value = (entry as Record<string, unknown>)['former_keys'];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** The current key of the project that lists `key` in its `former_keys`, or null. */
export function findProjectByFormerKey(projects: Record<string, unknown>, key: string): string | null {
  for (const [current, entry] of Object.entries(projects)) {
    if (formerKeysOf(entry).includes(key)) return current;
  }
  return null;
}
