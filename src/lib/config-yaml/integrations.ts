/**
 * Raw `integrations:` block in ~/.overdeck/config.yaml (PAN-6147, PAN-6507, PAN-6509, PAN-6601,
 * PAN-7718). Global layer only: `stripProjectSecurity` drops it from a project file, because whether a
 * Linear, GitHub, Rally, Slack or Google Chat user can start agents on this machine is the operator's call.
 *
 * `rally.allowed_users` lists the Rally user ObjectIDs whose `@overdeck start` posts may start work
 * (PAN-6509 D-5). An empty list lets nobody start work, even with delegation on.
 *
 * `slack.channel_projects` maps a Slack channel id to the project key that requests from the channel
 * use when they name no issue and no project (PAN-6601 FR-7). A later layer replaces the whole map.
 * `google_chat.space_projects` is the same for a Google Chat space, by the id in `spaces/<id>` (PAN-7718).
 *
 * `outgoing.show_first` is not about one provider: with true, messages of Overdeck to a chat wait in "To approve"
 * before they go out (PAN-8465). Absent or false, they go out at once. `outgoing.questions_in_shared_places`: with true,
 * questions for the operator also show in the chat or the issue that their work came from, where others can read them
 * (PAN-8481). Absent or false, they go to the operator alone.
 */
export interface YamlIntegrationsConfig {
  linear?: { delegation?: boolean };
  /** PAN-6507: people with write access to a listed repository may start agents here; no list is off. */
  github?: { repositories?: string[]; assignee?: string | null };
  /** PAN-6509: Rally discussion commands; `allowed_users` holds Rally user ObjectIDs. */
  rally?: { delegation?: boolean; allowed_users?: ReadonlyArray<number | string> };
  /** PAN-6601: requests from Slack; `channel_projects` maps a channel id to a project key. */
  slack?: { delegation?: boolean; channel_projects?: Record<string, string> };
  /** PAN-7718: requests from Google Chat; `space_projects` maps a bare space id to a project key. */
  google_chat?: { delegation?: boolean; space_projects?: Record<string, string> };
  /** PAN-8465: `show_first` holds messages of Overdeck in "To approve" before they go out. PAN-8481: questions in shared places. */
  outgoing?: { show_first?: boolean; questions_in_shared_places?: boolean };
}

export interface NormalizedIntegrationsConfig {
  linear: { delegation: boolean };
  /** `repositories` holds lower-case `owner/repo` names without duplicates. */
  github: { repositories: readonly string[]; assignee: string | null };
  /** `allowedUsers` holds Rally user ObjectIDs as strings without duplicates. */
  rally: { delegation: boolean; allowedUsers: readonly string[] };
  /** `channelProjects` maps a Slack channel id to a project key, which may name no registered project. */
  slack: { delegation: boolean; channelProjects: Readonly<Record<string, string>> };
  /** `spaceProjects` maps a bare Google Chat space id to a project key, which may name no registered project. */
  googleChat: { delegation: boolean; spaceProjects: Readonly<Record<string, string>> };
  outgoing: { showFirst: boolean; questionsInSharedPlaces: boolean };
}

export const DEFAULT_NORMALIZED_INTEGRATIONS: NormalizedIntegrationsConfig = {
  linear: { delegation: false },
  github: { repositories: [], assignee: null },
  rally: { delegation: false, allowedUsers: [] },
  slack: { delegation: false, channelProjects: {} },
  googleChat: { delegation: false, spaceProjects: {} },
  outgoing: { showFirst: false, questionsInSharedPlaces: false },
};

/** A copy of `config` that shares no array or map with it (defaults and merges must not alias the default ones). */
export function cloneIntegrationsConfig(config: NormalizedIntegrationsConfig): NormalizedIntegrationsConfig {
  return {
    linear: { ...config.linear },
    github: { ...config.github, repositories: [...config.github.repositories] },
    rally: { ...config.rally, allowedUsers: [...config.rally.allowedUsers] },
    slack: { ...config.slack, channelProjects: { ...config.slack.channelProjects } },
    googleChat: { ...config.googleChat, spaceProjects: { ...config.googleChat.spaceProjects } },
    outgoing: { ...config.outgoing },
  };
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}$/;
/** A public channel (`C…`), a direct message (`D…`) or a private channel (`G…`). */
export const SLACK_CHANNEL_ID_RE = /^[CDG][A-Z0-9]{2,31}$/;
/** The id of `spaces/<id>`, as the events name it. */
export const GOOGLE_CHAT_SPACE_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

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

/** A map of the provider's ids to project keys; anything else throws and names the key. */
function projectMapOf(mapped: unknown, key: string, idPattern: RegExp, idName: string, example: string): Record<string, string> {
  if (typeof mapped !== 'object' || mapped === null || Array.isArray(mapped)) {
    throw new Error(`config.yaml: ${key} must be a mapping of ${idName}s to project keys`);
  }
  const next: Record<string, string> = {};
  for (const [id, project] of Object.entries(mapped)) {
    if (!idPattern.test(id)) {
      throw new Error(`config.yaml: ${key} has a key that is not a ${idName} such as ${example} (got: ${JSON.stringify(id)})`);
    }
    if (typeof project !== 'string' || project.trim() === '') {
      throw new Error(`config.yaml: ${key}.${id} must be a project key (got: ${JSON.stringify(project)})`);
    }
    next[id] = project.trim();
  }
  return next;
}

function slackOf(
  raw: YamlIntegrationsConfig['slack'],
  current: NormalizedIntegrationsConfig['slack'],
): NormalizedIntegrationsConfig['slack'] {
  const slack = blockOf(raw, 'integrations.slack');
  if (slack === null) return current;
  let { delegation, channelProjects } = current;
  if (slack.delegation !== undefined) {
    if (typeof slack.delegation !== 'boolean') {
      throw new Error(
        `config.yaml: integrations.slack.delegation must be true or false (got: ${String(slack.delegation)})`,
      );
    }
    delegation = slack.delegation;
  }
  if (slack.channel_projects !== undefined) {
    channelProjects = projectMapOf(slack.channel_projects, 'integrations.slack.channel_projects', SLACK_CHANNEL_ID_RE, 'Slack channel id', 'C0123ABCD');
  }
  return { delegation, channelProjects };
}

function googleChatOf(
  raw: YamlIntegrationsConfig['google_chat'],
  current: NormalizedIntegrationsConfig['googleChat'],
): NormalizedIntegrationsConfig['googleChat'] {
  const googleChat = blockOf(raw, 'integrations.google_chat');
  if (googleChat === null) return current;
  let { delegation, spaceProjects } = current;
  if (googleChat.delegation !== undefined) {
    if (typeof googleChat.delegation !== 'boolean') {
      throw new Error(
        `config.yaml: integrations.google_chat.delegation must be true or false (got: ${String(googleChat.delegation)})`,
      );
    }
    delegation = googleChat.delegation;
  }
  if (googleChat.space_projects !== undefined) {
    spaceProjects = projectMapOf(googleChat.space_projects, 'integrations.google_chat.space_projects', GOOGLE_CHAT_SPACE_ID_RE, 'Google Chat space id', 'AAAAbcd1234');
  }
  return { delegation, spaceProjects };
}

function outgoingOf(
  raw: YamlIntegrationsConfig['outgoing'],
  current: NormalizedIntegrationsConfig['outgoing'],
): NormalizedIntegrationsConfig['outgoing'] {
  const outgoing = blockOf(raw, 'integrations.outgoing');
  if (outgoing === null) return current;
  const valueOf = (key: 'show_first' | 'questions_in_shared_places', before: boolean): boolean => {
    const value: unknown = outgoing[key];
    if (value === undefined) return before;
    if (typeof value !== 'boolean') throw new Error(`config.yaml: integrations.outgoing.${key} must be true or false (got: ${String(value)})`);
    return value;
  };
  return {
    showFirst: valueOf('show_first', current.showFirst),
    questionsInSharedPlaces: valueOf('questions_in_shared_places', current.questionsInSharedPlaces),
  };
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
    slack: slackOf(block.slack, current.slack),
    googleChat: googleChatOf(block.google_chat, current.googleChat),
    outgoing: outgoingOf(block.outgoing, current.outgoing),
  };
}
