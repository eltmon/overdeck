/**
 * Which dashboard acts on a project (PAN-7850). Two homes on one machine can register the same repository, and
 * each used to run its patrols over the issues of both. Now one of them is responsible, and the others only look.
 *
 * It is worked out, not stored: the user's home comes first, then the home that was registered earliest, then by
 * path. Only a home in use counts. In doubt this home only looks. The one stored thing is a fact that never
 * changes, `~/.overdeck/homes/<id>.json`: this home exists since then.
 *
 * Every door that starts, closes, merges or writes to a tracker asks here, also for a person's click.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import type { Role } from '../agents/role.js';
import { extractPrefix } from '../issue-id.js';
import { getCanonicalOverdeckHome } from '../paths.js';
import { getProjectSync, projectsForPrefix, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { userAccess } from '../user-access.js';
import { issuesRepoStop, ticketsRepositoryOf } from './issues-repo.js';
import { canonicalPath, displayPath, expandHome } from './path-containment.js';
import { findProjectKeyByPath } from './project-key.js';

export type Responsibility = { readonly ours: true } | { readonly ours: false; readonly reason: string };

/** A dashboard writes its log all the time, so one that was silent for this long is not in use. */
const IN_USE_MS = 30 * 24 * 60 * 60 * 1000;
const HOMES_TTL_MS = 5_000;
const OURS: Responsibility = { ours: true };

interface Home {
  readonly path: string;
  /** Epoch ms of its registration; 0 for the user's home, and Infinity for a home that never registered. */
  readonly since: number;
}

const homesDir = (): string => join(getCanonicalOverdeckHome(), 'homes');
export const homeId = (home: string): string => createHash('sha256').update(home).digest('hex').slice(0, 16);

/** Whether a dashboard has run with this home as a home of its own (`~/.overdeck/homes/<id>.json`). */
export const isRegisteredHome = (home: string): boolean => existsSync(join(homesDir(), `${homeId(canonicalPath(home))}.json`));

function isInUse(home: string): boolean {
  try {
    return Date.now() - statSync(join(home, 'logs', 'dashboard.log')).mtimeMs < IN_USE_MS;
  } catch {
    return false;
  }
}

function registeredHomes(): Home[] {
  let files: string[];
  try {
    files = readdirSync(homesDir());
  } catch {
    return [];
  }
  return files.filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      const { path, since } = JSON.parse(readFileSync(join(homesDir(), name), 'utf-8')) as { path?: unknown; since?: unknown };
      return typeof path === 'string' ? [{ path, since: Date.parse(String(since)) || Infinity }] : [];
    } catch {
      return []; // Being written right now.
    }
  });
}

let known: { self: string; usersHome: string; at: number; since: number; others: Home[] } | null = null;

/** The other homes in use, and since when this one is registered. */
function homes(self: string): { since: number; others: Home[] } {
  const now = Date.now();
  const usersHome = getCanonicalOverdeckHome();
  if (known?.self === self && known.usersHome === usersHome && Math.abs(now - known.at) < HOMES_TTL_MS) return known;
  const registered = registeredHomes();
  const first = canonicalPath(usersHome);
  known = {
    self,
    usersHome,
    at: now,
    since: registered.find(({ path }) => path === self)?.since ?? Infinity,
    others: [{ path: first, since: 0 }, ...registered.filter(({ path }) => path !== first && path !== self)].filter(({ path }) => isInUse(path)),
  };
  return known;
}

const ranksBefore = (a: Home, b: Home): boolean => (a.since === b.since ? a.path < b.path : a.since < b.since);

/** What makes two registrations the same project. An equal ticket prefix does not: two Linear workspaces can share a team key. */
function identities(project: ProjectConfig): string[] {
  const root = canonicalPath(project.path);
  // PAN-8020: two homes that have only the tickets repository in common would both act on its tickets.
  const tickets = ticketsRepositoryOf(project);
  return [
    `path:${root}`,
    ...(project.workspace?.repos ?? []).flatMap(({ path }) => (path ? [`path:${canonicalPath(resolve(root, expandHome(path)))}`] : [])),
    ...(project.github_repo ? [`github:${project.github_repo.toLowerCase()}`] : []),
    ...(tickets ? [`github:${tickets.owner}/${tickets.repo}`.toLowerCase()] : []),
    ...(project.gitlab_repo ? [`gitlab:${project.gitlab_repo.toLowerCase()}`] : []),
  ];
}

const registries = new Map<string, { stamp: string; projects: ReadonlySet<string> | null }>();

/** The identities of all projects of another home; null when its projects.yaml cannot be read. */
function projectsOf(home: string): ReadonlySet<string> | null {
  const file = join(home, 'projects.yaml');
  let stamp: string;
  try {
    const { mtimeMs, size } = statSync(file);
    stamp = `${mtimeMs}:${size}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? new Set() : null;
  }
  const last = registries.get(home);
  if (last?.stamp === stamp) return last.projects;
  let projects: ReadonlySet<string> | null;
  try {
    const registry = parse(readFileSync(file, 'utf-8')) as { projects?: Record<string, ProjectConfig> | null } | null;
    projects = new Set(Object.values(registry?.projects ?? {}).flatMap((project) => (project?.path ? identities(project) : [])));
  } catch {
    projects = null;
  }
  registries.set(home, { stamp, projects });
  return projects;
}

const onlyLooks = (self: string, what: string, why: string): Responsibility => ({
  ours: false, reason: `This dashboard (${displayPath(self)}) only looks at ${what}: ${why}`,
});

/** Runs `judge` only in an other home with another home in use; the user's home reads no other registry. */
function judged(what: () => string, judge: (self: string) => Responsibility): Responsibility {
  const { home, isUsersHome } = userAccess();
  if (isUsersHome || homes(home).others.length === 0) return OURS;
  try {
    return judge(home);
  } catch {
    return onlyLooks(home, what(), 'its projects.yaml cannot be read.');
  }
}

const unowned = (self: string, what: string): Responsibility => onlyLooks(self, what, 'no project in its projects.yaml owns it.');

export function projectResponsibility(key: string): Responsibility {
  return judged(() => key, (self) => {
    const project = getProjectSync(key);
    if (!project) return unowned(self, key);
    const { since, others } = homes(self);
    const mine = identities(project);
    for (const other of others) {
      const theirs = projectsOf(other.path);
      const place = displayPath(other.path);
      if (theirs === null) return onlyLooks(self, key, `${place}/projects.yaml cannot be read, and the dashboard of ${place} may be responsible for it.`);
      if (mine.some((identity) => theirs.has(identity)) && ranksBefore(other, { path: self, since })) {
        return onlyLooks(self, key, `the dashboard of ${place} is responsible for it. To change that, remove the project from ${place}/projects.yaml.`);
      }
    }
    return OURS;
  });
}

export function issueResponsibility(issueId: string): Responsibility {
  const what = issueId.toUpperCase();
  // PAN-8020: in the user's home too. Nobody acts on a ticket whose number may mean another issue.
  const stop = issuesRepoStop(issueId);
  if (stop) return { ours: false, reason: stop };
  return judged(() => what, (self) => {
    const project = resolveProjectFromIssueSync(issueId);
    if (project) return projectResponsibility(project.projectKey);
    // PAN-7807: several projects share the prefix and none was chosen for this ticket. Ours when all of them are.
    const answers = projectsForPrefix(extractPrefix(issueId) ?? '').map(({ key }) => projectResponsibility(key));
    return answers.length === 0 ? unowned(self, what) : answers.find(({ ours }) => !ours) ?? OURS;
  });
}

export function pathResponsibility(path: string): Responsibility {
  return judged(() => displayPath(path), (self) => {
    const key = findProjectKeyByPath(path);
    return key ? projectResponsibility(key) : unowned(self, displayPath(path));
  });
}

const logged = new Set<string>();

function logOnce(reason: string, about = reason): void {
  if (logged.has(about)) return;
  logged.add(about);
  console.log(`[overdeck] ${reason}`);
}

/**
 * For a patrol, which asks before it reads a tracker or stops anything. The log has the reason once per project;
 * issues of no project count as one per ticket prefix.
 */
export function isIssueOurs(issueId: string): boolean {
  const answer = issueResponsibility(issueId);
  if (answer.ours) return true;
  const id = issueId.toUpperCase();
  logOnce(answer.reason, answer.reason.replace(id, id.replace(/\d+$/, '')));
  return false;
}

/** For a patrol that walks projects: the log has the reason once. */
export function isProjectOurs(key: string): boolean {
  const answer = projectResponsibility(key);
  if (!answer.ours) logOnce(answer.reason);
  return answer.ours;
}

/** For a patrol that lists the issues of a whole prefix: true when one of its projects is ours. */
export function isPrefixOurs(prefix: string): boolean {
  const answer = judged(() => prefix, (self) => {
    const answers = projectsForPrefix(prefix).map(({ key }) => projectResponsibility(key));
    return answers.find(({ ours }) => ours) ?? answers[0] ?? unowned(self, prefix);
  });
  if (!answer.ours) logOnce(answer.reason);
  return answer.ours;
}

/** The roles whose id is an issue. The others get an agent id there. */
const ISSUE_ROLES: readonly Role[] = ['plan', 'work', 'review', 'test', 'ship', 'strike'];

export function assertIssueOurs(issueId: string, role: Role): void {
  if (!ISSUE_ROLES.includes(role)) return;
  const answer = issueResponsibility(issueId);
  if (!answer.ours) throw new Error(answer.reason);
}

/** Writes down once that this home exists. The user's home needs no entry: it always comes first. */
export async function registerThisHome(): Promise<void> {
  const { home, isUsersHome } = userAccess();
  if (isUsersHome) return;
  await mkdir(homesDir(), { recursive: true });
  const fact = `${JSON.stringify({ path: home, since: new Date().toISOString() })}\n`;
  await writeFile(join(homesDir(), `${homeId(home)}.json`), fact, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  known = null;
}
