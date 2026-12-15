/**
 * Raw `integrations:` block in ~/.overdeck/config.yaml (PAN-6147, PAN-6507). Global layer only:
 * `stripProjectSecurity` drops it from a project file, because whether a Linear or GitHub user can
 * start agents on this machine is the operator's call.
 */
export interface YamlIntegrationsConfig {
  linear?: { delegation?: boolean };
  /** PAN-6507: people with write access to a listed repository may start agents here; no list is off. */
  github?: { repositories?: string[]; assignee?: string | null };
}

export interface NormalizedIntegrationsConfig {
  linear: { delegation: boolean };
  /** `repositories` holds lower-case `owner/repo` names without duplicates. */
  github: { repositories: readonly string[]; assignee: string | null };
}

export const DEFAULT_NORMALIZED_INTEGRATIONS: NormalizedIntegrationsConfig = {
  linear: { delegation: false },
  github: { repositories: [], assignee: null },
};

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

/** Fold one layer, each provider on its own; a block or value of the wrong shape throws at load, like `computer_use`. */
export function normalizeIntegrationsConfig(
  raw: YamlIntegrationsConfig | null | undefined,
  current: NormalizedIntegrationsConfig,
): NormalizedIntegrationsConfig {
  const block = blockOf(raw, 'integrations');
  if (block === null) return current;
  return { linear: linearOf(block.linear, current.linear), github: githubOf(block.github, current.github) };
}
