/**
 * Compares the user's GitHub App with the one list of permissions and events (PAN-6896 WI-7).
 *
 * Two levels can fall short. The App's registration can lack a row, which its owner fixes on the
 * App's permissions page. An installation can lack a row the registration already has, until that
 * account's owner accepts it on the installation's page (D-12). Only a missing required row is
 * counted and raises the Needs you item; a missing optional row is reported separately, in
 * `optionalMissing`, for information only (PAN-6917 D-2, D-3).
 *
 * GitHub is read with the App's own JWT. A failed read becomes one fixed sentence with the status,
 * never GitHub's text.
 */

import type { GitHubAppCheck, GitHubAppMissing, GitHubAppRequirement } from '@overdeck/contracts';
import { generateAppJwt, withGitHubTimeout } from './github-app-auth.js';
import { readAppKey } from './github-app-credential-store.js';
import { accessSatisfies, extraPermissionOf, GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS } from './github-app-requirements.js';
import { appAuthFetch } from './github-quota/rest-meter.js';

const PAGE_SIZE = 100;

export interface AppKey {
  appId: string;
  privateKey: string;
}

export interface AppGrants {
  permissions: Record<string, string>;
  events: string[];
}

export interface AppRegistration extends AppGrants {
  slug: string;
  owner: { login: string; type: 'User' | 'Organization' };
}

export interface AppInstallation extends AppGrants {
  id: string;
  account: string;
  htmlUrl: string | null;
}

export interface AppCheckDeps {
  fetchImpl?: typeof fetch;
  readKey?: () => Promise<AppKey | null>;
  now?: () => number;
}

/** A failed read. The message is a fixed sentence that is safe to show. */
export class GitHubAppReadError extends Error {
  readonly _tag = 'GitHubAppReadError';

  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = 'GitHubAppReadError';
  }
}

function refusalSentence(status: number): string {
  if (status === 401) return 'GitHub refused this App\'s key (401).';
  if (status === 404) return 'GitHub does not know this App (404).';
  return `GitHub could not answer (${status}).`;
}

async function appGet<T>(path: string, key: AppKey, deps: AppCheckDeps): Promise<T> {
  let jwt: string;
  try {
    jwt = generateAppJwt(key.appId, key.privateKey);
  } catch {
    throw new GitHubAppReadError('Overdeck could not use this App\'s private key.');
  }
  let answer: { status: number; body: T | null };
  try {
    answer = await withGitHubTimeout(`GET ${path.split('?')[0]}`, async (signal) => {
      const response = await appAuthFetch(path, {
        headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'User-Agent': 'overdeck' },
        signal,
      }, deps.fetchImpl);
      return { status: response.status, body: response.ok ? await response.json() as T : null };
    });
  } catch {
    throw new GitHubAppReadError('Overdeck could not reach GitHub.');
  }
  if (answer.body === null) throw new GitHubAppReadError(refusalSentence(answer.status), answer.status);
  return answer.body;
}

interface GrantsAnswer {
  permissions?: Record<string, string>;
  events?: string[];
}

const grantsOf = (answer: GrantsAnswer): AppGrants => ({ permissions: answer.permissions ?? {}, events: answer.events ?? [] });

export async function fetchAppRegistration(key: AppKey, deps: AppCheckDeps = {}): Promise<AppRegistration> {
  const app = await appGet<GrantsAnswer & { slug: string; owner?: { login?: string; type?: string } }>('/app', key, deps);
  return {
    ...grantsOf(app),
    slug: app.slug,
    owner: { login: app.owner?.login ?? '', type: app.owner?.type === 'Organization' ? 'Organization' : 'User' },
  };
}

/** Every installation that is not suspended. */
export async function fetchAppInstallations(key: AppKey, deps: AppCheckDeps = {}): Promise<AppInstallation[]> {
  type Row = GrantsAnswer & { id: number; account?: { login?: string } | null; html_url?: string; suspended_at?: string | null };
  const rows: Row[] = [];
  for (let page = 1; ; page += 1) {
    const answer = await appGet<Row[]>(`/app/installations?per_page=${PAGE_SIZE}&page=${page}`, key, deps);
    rows.push(...answer);
    if (answer.length < PAGE_SIZE) break;
  }
  return rows.filter((row) => !row.suspended_at).map((row) => ({
    ...grantsOf(row),
    id: String(row.id),
    account: row.account?.login ?? '',
    htmlUrl: row.html_url ?? null,
  }));
}

/** The installation on the owner's own account, else the lowest id, else null. */
export function pickHomeInstallation(installations: readonly AppInstallation[], ownerLogin: string): AppInstallation | null {
  const own = installations.find(({ account }) => account.toLowerCase() === ownerLogin.toLowerCase());
  return own ?? [...installations].sort((a, b) => Number(a.id) - Number(b.id))[0] ?? null;
}

/** The id of the home installation, or null while the App is installed nowhere. */
export async function findHomeInstallationId(deps: AppCheckDeps = {}): Promise<string | null> {
  const key = await (deps.readKey ?? readAppKey)();
  if (key === null) return null;
  const installations = await fetchAppInstallations(key, deps);
  if (installations.length <= 1) return installations[0]?.id ?? null;
  const { owner } = await fetchAppRegistration(key, deps);
  return pickHomeInstallation(installations, owner.login)?.id ?? null;
}

/** `Actions (read-only)`, or `Actions (write)`: the text the optional permission an event brings along shows as. */
function alsoAsksText(permission: { label: string; access: string }): string {
  return `${permission.label} (${permission.access === 'read' ? 'read-only' : permission.access})`;
}

/** Every row of the list, as the view shows it. */
export function gitHubAppRequirements(): GitHubAppRequirement[] {
  return [
    ...GITHUB_APP_PERMISSIONS.map(({ name, label, access, tier, reason }) => ({ kind: 'permission' as const, name, label, access, tier, reason })),
    ...GITHUB_APP_EVENTS.map((event) => {
      const extra = extraPermissionOf(event);
      return {
        kind: 'event' as const, name: event.name, label: event.label, access: null, tier: event.tier, reason: event.reason,
        ...(extra ? { alsoAsks: alsoAsksText(extra) } : {}),
      };
    }),
  ];
}

const satisfies = (grants: AppGrants, row: GitHubAppRequirement): boolean =>
  row.access === null ? grants.events.includes(row.name) : accessSatisfies(grants.permissions[row.name], row.access);

function missingRows(grants: AppGrants, rows: readonly GitHubAppRequirement[]): GitHubAppMissing[] {
  return rows.filter((row) => !satisfies(grants, row)).map((row) => ({
    ...row,
    current: row.kind === 'permission' ? grants.permissions[row.name] ?? null : null,
  }));
}

function permissionsPage({ slug, owner }: AppRegistration): string {
  return owner.type === 'Organization'
    ? `https://github.com/organizations/${owner.login}/settings/apps/${slug}/permissions`
    : `https://github.com/settings/apps/${slug}/permissions`;
}

function installationPage({ id, htmlUrl }: AppInstallation): string {
  return htmlUrl?.startsWith('https://github.com/') ? htmlUrl : `https://github.com/settings/installations/${id}`;
}

export async function checkGitHubApp(deps: AppCheckDeps = {}): Promise<GitHubAppCheck> {
  const checkedAt = new Date((deps.now ?? Date.now)()).toISOString();
  let registration: AppRegistration | null = null;
  try {
    const key = await (deps.readKey ?? readAppKey)();
    if (key === null) throw new GitHubAppReadError('No GitHub App is set up on this machine.');
    registration = await fetchAppRegistration(key, deps);
    const installations = await fetchAppInstallations(key, deps);
    const granted = registration;
    const rows = gitHubAppRequirements();
    const required = rows.filter(({ tier }) => tier === 'required');
    const optional = rows.filter(({ tier }) => tier === 'optional');
    const registered = (list: readonly GitHubAppRequirement[]) => list.filter((row) => satisfies(granted, row));
    return {
      checkedAt,
      slug: registration.slug,
      permissionsUrl: permissionsPage(registration),
      missing: missingRows(registration, required),
      optionalMissing: missingRows(registration, optional),
      installations: installations.map((installation) => ({
        id: installation.id,
        account: installation.account,
        missing: missingRows(installation, registered(required)),
        optionalMissing: missingRows(installation, registered(optional)),
        reviewUrl: installationPage(installation),
      })),
      error: null,
    };
  } catch (error) {
    return {
      checkedAt,
      slug: registration?.slug ?? null,
      permissionsUrl: registration ? permissionsPage(registration) : null,
      missing: [],
      installations: [],
      error: error instanceof GitHubAppReadError ? error.message : 'Overdeck could not read this App\'s files.',
    };
  }
}
