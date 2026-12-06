/**
 * Browser profile resolution (PAN-6044, PRD §5.4 and §5.6): which profile a new tab uses
 * when the request names none, and the managed profiles the scope rule creates.
 *
 * Plain async functions over the profile store, config and project lookups, with injected
 * deps for tests. They never import the browser host, so `defaultServerBrowserDeps` can use
 * them as `resolveProfile` and `profileExists` without a cycle; `BrowserProfiles` calls the
 * same functions. First match wins:
 *
 * 1. A binding for the owner itself (`issue:<ID>` or `conversation:<name>`).
 * 2. A binding for the owner's project.
 * 3. The scope rule (`browser.profile_scope`): `project` → `m-project-<key>`; `workspace` →
 *    `m-issue-<ID>` for an issue owner, `m-project-<key>` for a conversation with a project.
 * 4. `browser.default_profile` when that profile exists, else `default`.
 *
 * A binding that names a profile that no longer exists is skipped.
 */
import type { BrowserProfileBindingScope, BrowserTabOwner } from '@overdeck/contracts';
import { DEFAULT_BROWSER_PROFILE_ID, isBuiltInBrowserProfileId } from '@overdeck/contracts';
import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { readBrowserConfig } from './config.js';
import { createSqliteProfileStore, type ProfileStore, type StoredProfile } from './profile-store.js';

export interface ProfileResolutionDeps {
  readonly profiles: ProfileStore;
  readonly readConfig: () => Pick<NormalizedBrowserConfig, 'defaultProfile' | 'profileScope'>;
  /** The project key of an issue, or null. */
  readonly projectForIssue: (issueId: string) => Promise<string | null>;
  /** The project key of a conversation, or null. */
  readonly projectForConversation: (name: string) => Promise<string | null>;
  readonly now: () => number;
}

export function defaultProfileResolutionDeps(overrides: Partial<ProfileResolutionDeps> = {}): ProfileResolutionDeps {
  return {
    profiles: createSqliteProfileStore(),
    readConfig: readBrowserConfig,
    projectForIssue: async (issueId) => {
      const [{ resolveProjectFromIssue }, { Effect }] = await Promise.all([import('../projects.js'), import('effect')]);
      const resolved = await Effect.runPromise(resolveProjectFromIssue(issueId)).catch(() => null);
      return resolved?.projectKey ?? null;
    },
    projectForConversation: async (name) => {
      const { getConversationByName } = await import('../overdeck/conversations.js');
      return getConversationByName(name)?.projectKey ?? null;
    },
    now: Date.now,
    ...overrides,
  };
}

/** The managed profile id the scope rule gives a project or an issue workspace. */
export function managedProfileId(owner: Extract<BrowserProfileBindingScope, { kind: 'project' | 'issue' }>): string {
  return owner.kind === 'project' ? `m-project-${owner.projectKey}` : `m-issue-${owner.issueId}`;
}

/** The managed profile's display name: the project key, or `feature-<issue id lowercased>`. */
export function managedProfileName(owner: Extract<BrowserProfileBindingScope, { kind: 'project' | 'issue' }>): string {
  return owner.kind === 'project' ? owner.projectKey : `feature-${owner.issueId.toLowerCase()}`;
}

/** Whether a profile exists: a built-in, or a stored profile. */
export async function profileExists(profileId: string, deps: Pick<ProfileResolutionDeps, 'profiles'> = defaultProfileResolutionDeps()): Promise<boolean> {
  if (isBuiltInBrowserProfileId(profileId)) return true;
  return (await deps.profiles.getProfile(profileId)) !== null;
}

/** Returns the managed profile of a project or issue, creating it on first use. */
export async function ensureManagedProfile(
  owner: Extract<BrowserProfileBindingScope, { kind: 'project' | 'issue' }>,
  deps: Pick<ProfileResolutionDeps, 'profiles' | 'now'>,
): Promise<string> {
  const profileId = managedProfileId(owner);
  if ((await deps.profiles.getProfile(profileId)) !== null) return profileId;
  const now = deps.now();
  const profile: StoredProfile = {
    profileId,
    name: managedProfileName(owner),
    kind: 'managed',
    owner,
    source: null,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await deps.profiles.insertProfile(profile);
  } catch (error) {
    // Two resolutions raced: the other insert won, and the profile exists.
    if ((await deps.profiles.getProfile(profileId)) === null) throw error;
  }
  return profileId;
}

async function boundProfile(scope: BrowserProfileBindingScope, deps: ProfileResolutionDeps): Promise<string | null> {
  const binding = await deps.profiles.getBinding(scope);
  if (binding === null) return null;
  return (await profileExists(binding.profileId, deps)) ? binding.profileId : null;
}

/** Picks the profile a new tab of `owner` uses (§5.4). `owner` is already normalized. */
export async function resolveProfileForOwner(
  owner: BrowserTabOwner,
  deps: ProfileResolutionDeps = defaultProfileResolutionDeps(),
): Promise<string> {
  const own: BrowserProfileBindingScope | null =
    owner.kind === 'issue'
      ? { kind: 'issue', issueId: owner.issueId }
      : owner.kind === 'conversation'
        ? { kind: 'conversation', name: owner.name }
        : null;
  if (own !== null) {
    const bound = await boundProfile(own, deps);
    if (bound !== null) return bound;
  }

  const projectKey =
    owner.kind === 'issue'
      ? await deps.projectForIssue(owner.issueId)
      : owner.kind === 'conversation'
        ? await deps.projectForConversation(owner.name)
        : null;
  if (projectKey !== null) {
    const bound = await boundProfile({ kind: 'project', projectKey }, deps);
    if (bound !== null) return bound;
  }

  const config = deps.readConfig();
  if (config.profileScope === 'workspace' && owner.kind === 'issue') {
    return ensureManagedProfile({ kind: 'issue', issueId: owner.issueId }, deps);
  }
  if (config.profileScope !== 'shared' && projectKey !== null) {
    return ensureManagedProfile({ kind: 'project', projectKey }, deps);
  }

  if (config.defaultProfile !== DEFAULT_BROWSER_PROFILE_ID && (await profileExists(config.defaultProfile, deps))) {
    return config.defaultProfile;
  }
  return DEFAULT_BROWSER_PROFILE_ID;
}
