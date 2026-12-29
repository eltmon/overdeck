/**
 * The stored home of a ticket (PAN-7807), as `projects.ts` reads it.
 *
 * Several projects can share one issue prefix. The home of such a ticket is the `home` field of
 * `<OVERDECK_HOME>/issue-members/<issue>.json`, the record that `workspace-manager/issue-members.ts`
 * owns and writes. A ticket without member projects has a home-only record (`members: []`).
 *
 * This module is a leaf: `issue-members.ts` imports `projects.ts`, and the resolver in `projects.ts`
 * needs the home, so the reader imports neither of them.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getOverdeckHome } from './paths.js';

export type StoredHome = { kind: 'none' } | { kind: 'home'; home: string } | { kind: 'unreadable'; path: string };

/** A project that claims a prefix, with what the workspace path needs. */
interface Sharer {
  readonly key: string;
  readonly project: WorkspaceOwner;
}

interface WorkspaceOwner {
  path: string;
  workspace?: { workspaces_dir?: string };
}

/**
 * Within this window an answer is given again without a look at the disk, as for projects.yaml
 * (`PROJECTS_STAT_TTL_MS`). Writers in this process call `forgetStoredHome`, so only a change made
 * by another process takes up to this long to show.
 */
export const STORED_HOME_TTL_MS = 2_000;
let ttlOverride: number | null = null;

/** 0 under Vitest unless a test opts in: tests rewrite records between reads. */
function fresh(checkedAt: number): boolean {
  return Date.now() - checkedAt < (ttlOverride ?? (process.env.VITEST ? 0 : STORED_HOME_TTL_MS));
}

export function _setStoredHomeTtlForTests(ms: number | null): void { ttlOverride = ms; }

const records = new Map<string, { checkedAt: number; stamp: string; stored: StoredHome }>();
const workspaceHomes = new Map<string, { checkedAt: number; sharers: readonly Sharer[]; home: Sharer | null }>();

export function issueMembersDir(): string {
  return join(getOverdeckHome(), 'issue-members');
}

export function issueMembersPath(issueId: string): string {
  return join(issueMembersDir(), `${issueId.toLowerCase()}.json`);
}

/** The home workspace path an issue's workspace is created at (`createWorkspace`'s rule). */
export function homeWorkspacePath(homeConfig: WorkspaceOwner, issueId: string): string {
  return join(homeConfig.path, homeConfig.workspace?.workspaces_dir || 'workspaces', `feature-${issueId.toLowerCase()}`);
}

function decode(issueId: string, path: string): StoredHome {
  try {
    const record = JSON.parse(readFileSync(path, 'utf-8')) as { version?: unknown; issue?: unknown; home?: unknown; members?: unknown } | null;
    if (record?.version === 1 && typeof record.issue === 'string' && record.issue.toLowerCase() === issueId.toLowerCase()
      && typeof record.home === 'string' && record.home !== '' && Array.isArray(record.members)) {
      return { kind: 'home', home: record.home };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
  }
  return { kind: 'unreadable', path };
}

/** The home stored for the ticket. Never throws: a record that cannot be read or decoded is `unreadable`. */
export function readStoredHome(issueId: string): StoredHome {
  const path = issueMembersPath(issueId);
  const known = records.get(path);
  if (known && fresh(known.checkedAt)) return known.stored;
  let stamp: string;
  try {
    const info = statSync(path, { bigint: true });
    stamp = `${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch (error) {
    stamp = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  const stored: StoredHome = stamp === 'absent' ? { kind: 'none' }
    : stamp === 'unreadable' ? { kind: 'unreadable', path }
      : known?.stamp === stamp ? known.stored : decode(issueId, path);
  records.set(path, { checkedAt: Date.now(), stamp, stored });
  return stored;
}

/** Every writer of the ticket's record calls this after its write. */
export function forgetStoredHome(issueId: string): void {
  const path = issueMembersPath(issueId);
  records.delete(path);
  workspaceHomes.delete(path);
}

/** The one sharer that has the ticket's workspace, or null when none or several have it. */
function sharerWithWorkspace<S extends Sharer>(issueId: string, sharers: readonly S[]): S | null {
  const path = issueMembersPath(issueId);
  const known = workspaceHomes.get(path);
  if (known && known.sharers === sharers && fresh(known.checkedAt)) return known.home as S | null;
  const holders = sharers.filter(({ project }) => existsSync(homeWorkspacePath(project, issueId)));
  const home = holders.length === 1 ? holders[0]! : null;
  workspaceHomes.set(path, { checkedAt: Date.now(), sharers, home });
  return home;
}

/**
 * The home of a ticket among the projects that share its prefix: the stored one, else the one that
 * has its workspace, else null. A stored home that is no sharer, and a record that cannot be read,
 * give null too, so nothing runs in a project that nobody chose.
 */
export function homeAmongSharers<S extends Sharer>(issueId: string, sharers: readonly S[]): S | null {
  const stored = readStoredHome(issueId);
  if (stored.kind === 'none') return sharerWithWorkspace(issueId, sharers);
  return stored.kind === 'home' ? sharers.find(({ key }) => key === stored.home) ?? null : null;
}

export function listNames(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The one refusal for a ticket without a usable home. `claimants` are the project keys that use its prefix. */
export function missingHomeText(issueId: string, prefix: string, claimants: readonly string[]): string {
  const id = issueId.toUpperCase();
  const stored = readStoredHome(issueId);
  if (stored.kind === 'unreadable') {
    return `${id} has no home project, because its record ${stored.path} cannot be read. An operator must repair that file.`;
  }
  const what = stored.kind === 'home' && !claimants.includes(stored.home)
    ? `${id} has the home project ${stored.home}, which no longer uses the prefix ${prefix}.`
    : `${id} has no home project.`;
  const who = claimants.length > 1 ? `is shared by ${listNames(claimants)}` : `belongs to ${listNames(claimants)}`;
  return `${what} The prefix ${prefix} ${who}. Choose one with "pan project home ${id}=<project>", or on the order book's page.`;
}

