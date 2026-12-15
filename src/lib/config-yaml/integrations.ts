/**
 * Raw `integrations:` block in ~/.overdeck/config.yaml (PAN-6147, PAN-6509). Global layer only:
 * `stripProjectSecurity` drops it from a project file, because whether a Linear or Rally user can
 * start agents on this machine is the operator's call.
 *
 * `rally.allowed_users` lists the Rally user ObjectIDs whose `@overdeck start` posts may start work
 * (PAN-6509 D-5). An empty list lets nobody start work, even with delegation on.
 */
export interface YamlIntegrationsConfig {
  linear?: { delegation?: boolean };
  rally?: { delegation?: boolean; allowed_users?: ReadonlyArray<number | string> };
}

export interface NormalizedIntegrationsConfig {
  linear: { delegation: boolean };
  rally: { delegation: boolean; allowedUsers: readonly string[] };
}

export const DEFAULT_NORMALIZED_INTEGRATIONS: NormalizedIntegrationsConfig = {
  linear: { delegation: false },
  rally: { delegation: false, allowedUsers: [] },
};

/** A copy of `config` that shares no array with it (defaults and merges must not alias the default list). */
export function cloneIntegrationsConfig(config: NormalizedIntegrationsConfig): NormalizedIntegrationsConfig {
  return { linear: { ...config.linear }, rally: { ...config.rally, allowedUsers: [...config.rally.allowedUsers] } };
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delegationOf(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`config.yaml: ${key} must be true or false (got: ${String(value)})`);
  }
  return value;
}

/** Rally user ObjectIDs: positive safe integers or digit strings, stored as strings without duplicates. */
function allowedUsersOf(value: unknown): string[] {
  const key = 'integrations.rally.allowed_users';
  if (!Array.isArray(value)) throw new Error(`config.yaml: ${key} must be a list of Rally user ObjectIDs`);
  const ids: string[] = [];
  for (const entry of value) {
    let id: string | null = null;
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) id = String(entry);
    else if (typeof entry === 'string' && /^\d+$/.test(entry.trim()) && /[1-9]/.test(entry)) id = entry.trim().replace(/^0+/, '');
    if (id === null) {
      throw new Error(`config.yaml: ${key} must be a list of Rally user ObjectIDs (got: ${String(entry)})`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Fold one layer; `linear` and `rally` fold independently. A bad value throws at load, naming the key. */
export function normalizeIntegrationsConfig(
  raw: YamlIntegrationsConfig | null | undefined,
  current: NormalizedIntegrationsConfig,
): NormalizedIntegrationsConfig {
  if (raw === null || raw === undefined) return current;
  if (!isMapping(raw)) {
    throw new Error('config.yaml: integrations must be a mapping');
  }
  let next = current;
  const linear = raw['linear'];
  if (linear !== null && linear !== undefined) {
    if (!isMapping(linear)) throw new Error('config.yaml: integrations.linear must be a mapping');
    if (linear['delegation'] !== undefined) {
      next = { ...next, linear: { ...next.linear, delegation: delegationOf(linear['delegation'], 'integrations.linear.delegation') } };
    }
  }
  const rally = raw['rally'];
  if (rally !== null && rally !== undefined) {
    if (!isMapping(rally)) throw new Error('config.yaml: integrations.rally must be a mapping');
    let rallyNext = next.rally;
    if (rally['delegation'] !== undefined) {
      rallyNext = { ...rallyNext, delegation: delegationOf(rally['delegation'], 'integrations.rally.delegation') };
    }
    if (rally['allowed_users'] !== undefined) {
      rallyNext = { ...rallyNext, allowedUsers: allowedUsersOf(rally['allowed_users']) };
    }
    if (rallyNext !== next.rally) next = { ...next, rally: rallyNext };
  }
  return next;
}
