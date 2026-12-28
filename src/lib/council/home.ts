/**
 * The identity, the stored facts and the tree of one council (PAN-7669).
 *
 * A council asks several models (its members, each a read-only worker) one question. Stored under
 * `~/.overdeck/councils/<id>/` are facts only: who was asked, what, and when each round began. Whether a
 * member still works, and what it answered, is read from its worker.
 *
 * All members read one throwaway worktree with a detached HEAD, so an agent that goes on editing its
 * workspace does not change what they see.
 */
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { promisify } from 'node:util';

import { listWorkers as listAllWorkers, type WorkerListing } from '../agents/worker/list.js';
import { addDetachedWorktree, commitExists, fetchBase, removeWorktree } from '../lanes/worktree.js';
import { getOverdeckHome } from '../paths.js';
import { resolveConfiguredRepos } from '../project-repos.js';
import type { ProjectConfig } from '../projects.js';
import type { RuntimeName } from '../runtimes/types.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;

const COUNCIL_ID_RE = /^\d{8}-[0-9a-f]{4}$/;
export const MEMBER_LETTERS = ['A', 'B', 'C', 'D', 'E'] as const;

export interface CouncilMember {
  letter: string;
  model: string;
  maker: string;
  harness: RuntimeName;
  reason: string;
}

export interface CouncilFacts {
  id: string;
  issueId: string | null;
  projectKey: string;
  title: string;
  kind: 'question' | 'review';
  score: boolean;
  parentId: string | null;
  tree: string;
  /** The commit the members read, by the repository's path inside the tree (`.` for a project with one repository). */
  commits: Record<string, string>;
  briefSha256: string;
  createdAt: string;
  members: CouncilMember[];
}

export interface CouncilRound {
  n: number;
  at: string;
  /** Each member's last report number when the round began; only later reports answer it. */
  after: Record<string, number>;
  /** The commit the tree was moved to for this round. */
  commit?: string;
}

export function newCouncilId(now: Date = new Date(), random: () => string = () => randomBytes(2).toString('hex')): string {
  return `${now.toISOString().slice(0, 10).replaceAll('-', '')}-${random()}`;
}

/**
 * The id the members' workers run under. Without an issue it is `COUNCIL_<PROJECT KEY>`, never with a
 * hyphen: `COUNCIL-42` would parse as an issue.
 */
export function workerIssueId(council: { issueId: string | null; projectKey: string }): string {
  return council.issueId?.toUpperCase() ?? `COUNCIL_${council.projectKey.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

export function memberWorkerName(councilId: string, letter: string): string {
  return `council-${councilId}-${letter}`;
}

// ─── Facts ───────────────────────────────────────────────────────────────────

function councilsRoot(): string {
  return join(getOverdeckHome(), 'councils');
}

/** Throws on anything but a council id, so an id from the command line cannot leave the councils folder. */
export function councilDir(id: string): string {
  if (!COUNCIL_ID_RE.test(id)) throw new Error(`${JSON.stringify(id)} is not a council id; run pan council list.`);
  return join(councilsRoot(), id);
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Writes the facts and the exact prompt, once, before the first member starts. */
export async function writeCouncil(facts: CouncilFacts, prompt: string): Promise<void> {
  const dir = councilDir(facts.id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'brief.md'), prompt, { flag: 'wx' });
  await writeFile(join(dir, 'council.json'), `${JSON.stringify(facts, null, 2)}\n`, { flag: 'wx' });
}

export async function readCouncil(id: string): Promise<CouncilFacts | null> {
  const text = await readOrNull(join(councilDir(id), 'council.json'));
  return text === null ? null : JSON.parse(text) as CouncilFacts;
}

export async function readBrief(id: string): Promise<string> {
  return readFile(join(councilDir(id), 'brief.md'), 'utf-8');
}

/** Every council on this machine, newest first. */
export async function listCouncils(): Promise<CouncilFacts[]> {
  const names = await readdir(councilsRoot()).catch(() => [] as string[]);
  const councils = await Promise.all(names.filter((name) => COUNCIL_ID_RE.test(name)).map(readCouncil));
  return councils
    .filter((facts): facts is CouncilFacts => facts !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Records why a member did not start. */
export async function writeStartFailure(id: string, letter: string, reason: string): Promise<void> {
  await writeFile(join(councilDir(id), `failed-${letter}.txt`), `${reason.trim()}\n`);
}

export async function readStartFailure(id: string, letter: string): Promise<string | null> {
  return (await readOrNull(join(councilDir(id), `failed-${letter}.txt`)))?.trim() ?? null;
}

/** Refuses to begin the same round twice, unless `replace` corrects one that this caller has just begun. */
export async function writeRound(id: string, round: CouncilRound, options: { replace?: boolean } = {}): Promise<void> {
  await writeFile(join(councilDir(id), `round-${round.n}.json`), `${JSON.stringify(round, null, 2)}\n`, { flag: options.replace ? 'w' : 'wx' });
}

/** Takes back a round that reached no member. */
export async function deleteRound(id: string, n: number): Promise<void> {
  await unlink(join(councilDir(id), `round-${n}.json`));
}

/** The rounds that have begun, first to last. */
export async function readRounds(id: string): Promise<CouncilRound[]> {
  const dir = councilDir(id);
  const names = (await readdir(dir)).filter((name) => /^round-\d+\.json$/.test(name));
  const rounds = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf-8')) as CouncilRound));
  return rounds.sort((a, b) => a.n - b.n);
}

/** Each member's worker by letter; a member that never started has none. */
export async function councilWorkers(
  facts: Pick<CouncilFacts, 'id' | 'issueId' | 'projectKey' | 'members'>,
  listWorkers: (filter: { issueId: string }) => Promise<WorkerListing[]> = listAllWorkers,
): Promise<Map<string, WorkerListing>> {
  const byName = new Map((await listWorkers({ issueId: workerIssueId(facts) })).map((worker) => [worker.facts?.name, worker]));
  return new Map(facts.members.flatMap(({ letter }) => {
    const worker = byName.get(memberWorkerName(facts.id, letter));
    return worker ? [[letter, worker] as const] : [];
  }));
}

// ─── Tree ────────────────────────────────────────────────────────────────────

export interface CreateTreeInput {
  councilId: string;
  project: { key: string; path: string; config: ProjectConfig };
  issueId: string | null;
  /** The commit to read instead of the workspace's HEAD or the target branch. */
  at?: string;
}

export interface CouncilTree {
  tree: string;
  commits: Record<string, string>;
  warnings: string[];
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** The issue's checkout of one repository. A workspace names its folders by repository name or by path. */
async function workspaceCheckout(workspace: string, single: boolean, names: string[]): Promise<string | null> {
  for (const dir of single ? [workspace] : names.map((name) => join(workspace, name))) {
    if (await exists(join(dir, '.git'))) return dir;
  }
  return null;
}

/** Creates the worktree (one for each repository) that all members of a council read. */
export async function createTree(input: CreateTreeInput): Promise<CouncilTree> {
  const { project, issueId, at } = input;
  const repos = resolveConfiguredRepos(project.key, project.path, project.config, issueId ?? workerIssueId({ issueId, projectKey: project.key }));
  const configured = project.config.workspace?.repos ?? [];
  const single = repos.length === 1;
  if (at && !single) {
    throw new Error(`--at names one commit, but ${project.key} has ${repos.length} repositories.`);
  }

  const tree = join(project.path, 'workspaces', `council-${input.councilId}`);
  const workspace = issueId ? join(project.path, 'workspaces', `feature-${issueId.toLowerCase()}`) : null;
  const commits: Record<string, string> = {};
  const warnings: string[] = [];
  try {
    for (const [index, repo] of repos.entries()) {
      const path = single ? '.' : normalize(configured[index]!.path);
      const checkout = workspace ? await workspaceCheckout(workspace, single, [repo.repoKey, path]) : null;

      let ref = at ?? 'HEAD';
      if (!at && !checkout) {
        const warning = await fetchBase(repo.repoPath);
        if (warning) warnings.push(warning);
        ref = `origin/${repo.targetBranch}`;
      }
      const source = checkout ?? repo.repoPath;
      if (!(await commitExists(source, ref))) throw new Error(`Commit ${ref} is not in ${source}; fetch it first.`);
      const commit = await git(source, 'rev-parse', '--verify', `${ref}^{commit}`);

      if (checkout) {
        const status = await git(checkout, 'status', '--porcelain');
        const changes = status ? status.split('\n').length : 0;
        if (changes > 0) {
          const left = changes === 1 ? '1 uncommitted change' : `${changes} uncommitted changes`;
          warnings.push(`The members read ${commit}; ${left} in ${checkout} ${changes === 1 ? 'is' : 'are'} not part of it.`);
        }
      }

      const target = join(tree, path);
      await mkdir(dirname(target), { recursive: true });
      await addDetachedWorktree(repo.repoPath, target, commit);
      commits[path] = commit;
    }
  } catch (error) {
    await removeTree({ tree, commits });
    throw error;
  }
  return { tree, commits, warnings };
}

/** Whether every repository of the tree is still there. */
export async function treeExists(council: Pick<CouncilFacts, 'tree' | 'commits'>): Promise<boolean> {
  return (await Promise.all(Object.keys(council.commits).map((path) => exists(join(council.tree, path, '.git'))))).every(Boolean);
}

/** Moves the tree of a project with one repository to `ref` and returns the commit. Refuses changed files. */
export async function moveTree(council: Pick<CouncilFacts, 'tree' | 'commits'>, ref: string): Promise<string> {
  if (!('.' in council.commits)) throw new Error('--at names one commit, but this council reads several repositories.');
  if (!(await commitExists(council.tree, ref))) throw new Error(`Commit ${ref} is not in ${council.tree}; fetch it first.`);
  if (await git(council.tree, 'status', '--porcelain')) throw new Error(`The tree ${council.tree} has changed files, so it cannot move to ${ref}.`);
  const commit = await git(council.tree, 'rev-parse', '--verify', `${ref}^{commit}`);
  await git(council.tree, 'checkout', '--quiet', '--detach', commit);
  return commit;
}

/** Removes a council's tree. Never forced: with changed files it stays, and the returned message names it. */
export async function removeTree(council: Pick<CouncilFacts, 'tree' | 'commits'>): Promise<string | null> {
  // Deepest first: a repository at `.` can hold the others.
  const paths = Object.keys(council.commits).filter((path) => path !== '.').sort((a, b) => b.length - a.length);
  if ('.' in council.commits) paths.push('.');
  for (const path of paths) {
    const dir = join(council.tree, path);
    if (!(await exists(dir))) continue;
    try {
      const repository = await git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      await removeWorktree(repository, dir);
    } catch (error) {
      return `The tree ${dir} was not removed: ${error instanceof Error ? error.message.trim() : String(error)}`;
    }
    // The folders above a nested repository; one that still holds something stays.
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      await rmdir(join(council.tree, parent)).catch(() => {});
    }
  }
  await rmdir(council.tree).catch(() => {});
  return null;
}
