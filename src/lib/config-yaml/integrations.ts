/**
 * Raw `integrations:` block in ~/.overdeck/config.yaml (PAN-6147, PAN-6507, PAN-6509). Global layer
 * only: `stripProjectSecurity` drops it from a project file, because whether a Linear, GitHub or
 * Rally user can start agents on this machine is the operator's call.
 *
 * `rally.allowed_users` lists the Rally user ObjectIDs whose `@overdeck start` posts may start work
 * (PAN-6509 D-5). An empty list lets nobody start work, even with delegation on.
 */
export interface YamlIntegrationsConfig {
  linear?: { delegation?: boolean };
  /** PAN-6507: people with write access to a listed repository may start agents here; no list is off. */
  github?: { repositories?: string[]; assignee?: string | null };
  /** PAN-6509: Rally discussion commands; `allowed_users` holds Rally user ObjectIDs. */
  rally?: { delegation?: boolean; allowed_users?: ReadonlyArray<number | string> };
}

export interface NormalizedIntegrationsConfig {
  linear: { delegation: boolean };
  /** `repositories` holds lower-case `owner/repo` names without duplicates. */
  github: { repositories: readonly string[]; assignee: string | null };
  /** `allowedUsers` holds Rally user ObjectIDs as strings without duplicates. */
  rally: { delegation: boolean; allowedUsers: readonly string[] };
}

export const DEFAULT_NORMALIZED_INTEGRATIONS: NormalizedIntegrationsConfig = {
  linear: { delegation: false },
  github: { repositories: [], assignee: null },
  rally: { delegation: false, allowedUsers: [] },
};

/** A copy of `config` that shares no array with it (defaults and merges must not alias the default lists). */
export function cloneIntegrationsConfig(config: NormalizedIntegrationsConfig): NormalizedIntegrationsConfig {
  return {
    linear: { ...config.linear },
    github: { ...config.github, repositories: [...config.github.repositories] },
    rally: { ...config.rally, allowedUsers: [...config.rally.allowedUsers] },
  };
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;

/** The named provider block, or null when it is absent; anything but a mapping throws. */
function blockOf<T extends object>(value: T | null | undefined, key: string): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`config.yaml: ${key} must be a mapping`);
  }
  return value;
}

function linearOf(
  raw: YamlIntegrationsConfig['linear'],
  current: NormalizedIntegrationsConfig['linear'],
): NormalizedIntegrationsConfig['linear'] {
  const linear = blockOf(raw, 'integrations.linear');
  if (linear === null || linear.delegation === undefined) return current;
  if (typeof linear.delegation !== 'boolean') {
    throw new Error(
      `config.yaml: integrations.linear.delegation must be true or false (got: ${String(linear.delegation)})`,
    );
  }
  return { delegation: linear.delegation };
}

function githubOf(
  raw: YamlIntegrationsConfig['github'],
  current: NormalizedIntegrationsConfig['github'],
): NormalizedIntegrationsConfig['github'] {
  const github = blockOf(raw, 'integrations.github');
  if (github === null) return current;
  let { repositories, assignee } = current;
  if (github.repositories !== undefined) {
    const listed: unknown = github.repositories;
    if (!Array.isArray(listed) || !listed.every((name) => typeof name === 'string' && REPOSITORY.test(name))) {
      throw new Error(
        `config.yaml: integrations.github.repositories must be a list of owner/repo names (got: ${JSON.stringify(listed)})`,
      );
    }
    repositories = [...new Set((listed as string[]).map((name) => name.toLowerCase()))];
  }
  if (github.assignee !== undefined) {
    if (github.assignee !== null && (typeof github.assignee !== 'string' || !LOGIN.test(github.assignee))) {
      throw new Error(
        `config.yaml: integrations.github.assignee must be a GitHub login or null (got: ${JSON.stringify(github.assignee)})`,
      );
    }
    assignee = github.assignee;
  }
  return { repositories, assignee };
}

function rallyOf(
  raw: YamlIntegrationsConfig['rally'],
  current: NormalizedIntegrationsConfig['rally'],
): NormalizedIntegrationsConfig['rally'] {
  const rally = blockOf(raw, 'integrations.rally');
  if (rally === null) return current;
  let { delegation, allowedUsers } = current;
  if (rally.delegation !== undefined) {
    if (typeof rally.delegation !== 'boolean') {
      throw new Error(
        `config.yaml: integrations.rally.delegation must be true or false (got: ${String(rally.delegation)})`,
      );
    }
    delegation = rally.delegation;
  }
  if (rally.allowed_users !== undefined) {
    const listed: unknown = rally.allowed_users;
    const ids = Array.isArray(listed) ? listed.map(rallyUserId) : null;
    if (ids === null || ids.some((id) => id === null)) {
      throw new Error(
        `config.yaml: integrations.rally.allowed_users must be a list of Rally user ObjectIDs (got: ${JSON.stringify(listed)})`,
      );
    }
    allowedUsers = [...new Set(ids as string[])];
  }
  return { delegation, allowedUsers };
}

/** A Rally user ObjectID: a positive safe integer or a digit string; null for anything else. */
function rallyUserId(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^0+(?=\d)/, '');
  return /^[1-9]\d*$/.test(trimmed) ? trimmed : null;
}

/** Fold one layer, each provider on its own; a block or value of the wrong shape throws at load, like `computer_use`. */
export function normalizeIntegrationsConfig(
  raw: YamlIntegrationsConfig | null | undefined,
  current: NormalizedIntegrationsConfig,
): NormalizedIntegrationsConfig {
  const block = blockOf(raw, 'integrations');
  if (block === null) return current;
  return {
    linear: linearOf(block.linear, current.linear),
    github: githubOf(block.github, current.github),
    rally: rallyOf(block.rally, current.rally),
  };
}
