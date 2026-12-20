/**
 * The manifest that creates the user's GitHub App, its name and the GitHub page it is sent to
 * (PAN-6896 WI-5, PAN-6917 WI-7). Pure: the permissions and events come from the one list, the
 * required rows plus the optional ones the user picks.
 */

import { accessSatisfies, extraPermissionOf, GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS } from './github-app-requirements.js';
import type { AccessLevel } from './github-app-requirements.js';
import type { GitHubIdentitiesSnapshot } from './github-repo-identity.js';

/** GitHub's limit for an App name. */
const MAX_APP_NAME_LENGTH = 34;

export type AppOwner = { kind: 'user'; login: string | null } | { kind: 'organization'; login: string };

export interface GitHubAppManifest {
  name: string;
  url: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  public: boolean;
  default_permissions: Record<string, string>;
  default_events: string[];
}

/** An Enterprise Managed User's login is `name_company`, so an underscore is valid; such a user can create Apps. */
export function isGitHubLogin(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/.test(value);
}

function assertOwner(owner: AppOwner): void {
  if (owner.login !== null && !isGitHubLogin(owner.login)) throw new Error('This is not a valid GitHub login.');
}

/** `overdeck-<login>`, or `overdeck-<suffix>` when the login is not known. The user can edit it on GitHub. */
export function appNameFor(owner: AppOwner, suffix: string): string {
  assertOwner(owner);
  return `overdeck-${owner.login ?? suffix}`.slice(0, MAX_APP_NAME_LENGTH).replace(/-+$/, '');
}

/** The row id of a permission (`issues:write`) or an event (`issue_comment`), as the user picks it. */
function optionalPermissionId(permission: { name: string; access: string }): string {
  return `${permission.name}:${permission.access}`;
}

/** The ids that are not optional rows of the list. */
export function unknownOptionalRows(ids: readonly string[]): string[] {
  const known = new Set<string>([
    ...GITHUB_APP_PERMISSIONS.filter(({ tier }) => tier === 'optional').map(optionalPermissionId),
    ...GITHUB_APP_EVENTS.filter(({ tier }) => tier === 'optional').map(({ name }) => name),
  ]);
  return ids.filter((id) => !known.has(id));
}

/** Raises `name` to `access` in `permissions`, unless it already holds at least that level. */
function upgrade(permissions: Map<string, AccessLevel>, name: string, access: AccessLevel): void {
  if (!accessSatisfies(permissions.get(name), access)) permissions.set(name, access);
}

/** Required rows, plus the picked optional ones and the permission each picked event brings along. */
function manifestGrants(optional: readonly string[]): Pick<GitHubAppManifest, 'default_permissions' | 'default_events'> {
  const picked = new Set(optional);
  const permissions = new Map<string, AccessLevel>();
  for (const permission of GITHUB_APP_PERMISSIONS) {
    if (permission.tier === 'required' || picked.has(optionalPermissionId(permission))) upgrade(permissions, permission.name, permission.access);
  }
  const events: string[] = [];
  for (const event of GITHUB_APP_EVENTS) {
    if (event.tier !== 'required' && !picked.has(event.name)) continue;
    events.push(event.name);
    const extra = extraPermissionOf(event);
    if (extra) upgrade(permissions, extra.name, extra.access);
  }
  return { default_permissions: Object.fromEntries(permissions), default_events: events };
}

export function buildManifest(
  p: { owner: AppOwner; suffix: string; relayUrl: string; redirectUrl: string; optional?: readonly string[] },
): GitHubAppManifest {
  return {
    name: appNameFor(p.owner, p.suffix),
    url: 'https://overdeck.ai',
    hook_attributes: { url: p.relayUrl, active: true },
    redirect_url: p.redirectUrl,
    public: false,
    ...manifestGrants(p.optional ?? []),
  };
}

/** Where the manifest form posts. GitHub returns `state` to the redirect URL unchanged. */
export function manifestFormAction(owner: AppOwner, state: string): string {
  assertOwner(owner);
  const base = owner.kind === 'organization'
    ? `https://github.com/organizations/${owner.login}/settings/apps/new`
    : 'https://github.com/settings/apps/new';
  return `${base}?state=${encodeURIComponent(state)}`;
}

/** The signed-in gh user first, then every other owner of a registered project, as an organization. */
export function ownerChoices(snapshot: GitHubIdentitiesSnapshot): AppOwner[] {
  const seen = new Set(snapshot.ghLogin === null ? [] : [snapshot.ghLogin.toLowerCase()]);
  const choices: AppOwner[] = [{ kind: 'user', login: snapshot.ghLogin }];
  for (const { owner } of snapshot.owners) {
    if (seen.has(owner.toLowerCase()) || !isGitHubLogin(owner)) continue;
    seen.add(owner.toLowerCase());
    choices.push({ kind: 'organization', login: owner });
  }
  return choices;
}
