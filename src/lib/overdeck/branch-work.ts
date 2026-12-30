/**
 * Whether anybody started an issue (PAN-8011), for the derived issue state
 * (`derived-issue-state.ts`).
 *
 * `pan plan finalize` commits the plan to the feature branch, so a branch ahead
 * of main proves work only when one of its commits is more than planning. The
 * other proof is the plan's own status: starting the work sets `running`, and a
 * new plan sets `proposed` again. The agent record is no proof, because it
 * survives a reset.
 *
 * What git cannot answer stays unknown, and then a branch ahead of main counts
 * as work, so nothing offers to start a second agent.
 *
 * Types are structural here, so this module does not import
 * `derived-issue-state.ts` back (`lint:circular` counts type-only imports).
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { DerivedBranchState } from '@overdeck/contracts';

import { backgroundExecFile } from '../background-exec.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { readBranchPlan } from '../xbrief/branch-plan.js';
import { isLegacyFinalizeSubject, PLAN_FINALIZED_TRAILER } from '../xbrief/plan-finalized.js';
import { workspacePlanStatus } from './derived-spec-exists.js';

const execFileAsync = promisify(execFile);

/** One branch's facts, read for this call. The server reads the shared map in `feature-branch-cache.ts` instead. */
export async function readBranchWithGit(projectPath: string, branch: string): Promise<DerivedBranchState | null> {
  const run = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync('git', args, { cwd: projectPath, encoding: 'utf-8', timeout: 15_000 });
      return stdout.trim();
    } catch {
      return null;
    }
  };
  const ahead = await run(['rev-list', '--count', `origin/main..${branch}`]);
  if (ahead === null) return null;
  const remote = await run(['rev-parse', '--verify', `origin/${branch}`]);
  const [local, seconds] = (await run(['log', '-1', '--format=%H %ct', branch]))?.split(' ') ?? [];
  return {
    name: branch,
    aheadOfMain: Number.parseInt(ahead, 10) || 0,
    pushed: remote !== null && remote === local,
    ...(seconds ? { committedAt: new Date(Number(seconds) * 1000).toISOString() } : {}),
  };
}

const PLANNING_FOLDERS = ['.pan/', '.overdeck/'];

/** The finalize commit, whatever it holds (it can carry design files), or a commit of planning files alone. */
function isPlanningCommit(commit: string, issueId: string): boolean {
  const [subject = '', trailer = '', names = ''] = commit.split('\x1f');
  if (trailer.trim() || isLegacyFinalizeSubject(subject, issueId)) return true;
  const files = names.split('\n').filter(Boolean);
  return files.length > 0 && files.every((file) => PLANNING_FOLDERS.some((folder) => file.startsWith(folder)));
}

/** `nothing`: no commit but merges. `unknown`: git failed. */
type BranchHolds = 'work' | 'planning' | 'nothing' | 'unknown';

/** Project and branch → what its commits proved at that commit time and distance from main. */
const branchLogs = new Map<string, { stamp: string; holds: Promise<BranchHolds> }>();

/** What the branch's commits ahead of main are, without those that are also on `known`. */
async function readCommits(projectPath: string, branch: DerivedBranchState, issueId: string, known?: DerivedBranchState, base = 'origin/main'): Promise<BranchHolds> {
  const { stdout } = await backgroundExecFile('git', [
    '-c', 'core.quotePath=false', 'log', '--no-merges', '--no-renames', '--name-only',
    `--format=%x00%s%x1f%(trailers:key=${PLAN_FINALIZED_TRAILER},valueonly)%x1f`,
    ...(known ? [`^${known.name}`] : []), `${base}..${branch.name}`,
  ], { cwd: projectPath, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  const commits = stdout.split('\0').slice(1);
  if (commits.length === 0) return 'nothing';
  return commits.every((commit) => isPlanningCommit(commit, issueId)) ? 'planning' : 'work';
}

/** `readCommits`, once per branch tip. A failed read is not kept. */
function commitsOn(projectPath: string, branch: DerivedBranchState, issueId: string, known?: DerivedBranchState, base?: string): Promise<BranchHolds> {
  if (!branch.committedAt) return Promise.resolve('unknown');
  const key = `${projectPath}\0${branch.name}\0${base ?? ''}`;
  const stamp = [branch, known].map((read) => `${read?.committedAt} ${read?.aheadOfMain}`).join(' ');
  const kept = branchLogs.get(key);
  if (kept?.stamp === stamp) return kept.holds;
  const holds: Promise<BranchHolds> = readCommits(projectPath, branch, issueId, known, base).catch(() => {
    if (branchLogs.get(key)?.holds === holds) branchLogs.delete(key);
    return 'unknown';
  });
  branchLogs.set(key, { stamp, holds });
  return holds;
}

/** PAN-8021: whether the branch's commits ahead of the ref `base` are all planning; undefined when git cannot say, or there are none. */
export async function onlyPlanningSince(projectPath: string, branch: DerivedBranchState, issueId: string, base: string): Promise<boolean | undefined> {
  const holds = await commitsOn(projectPath, branch, issueId, undefined, base);
  return holds === 'work' || holds === 'planning' ? holds === 'planning' : undefined;
}

/** Statuses a plan has only after its work was started. */
const STARTED_STATUSES = new Set(['running', 'blocked', 'completed']);

export interface StartFacts {
  /** The issue has a finished plan, also when that is only on its branch. */
  readonly specExists: boolean;
  /** False: the branch holds a work commit. Undefined: not known, or nothing to ask. */
  readonly onlyPlanning?: boolean;
  /** The plan says that its work was started, and no accepted start is missing its agent. */
  readonly planStarted?: boolean;
}

export async function readStartFacts(input: {
  readonly issueId: string;
  readonly projectPath: string;
  /** The tracker says that the issue is open. */
  readonly open: boolean;
  readonly hasPr: boolean;
  readonly hasLivePane: boolean;
  readonly branch: DerivedBranchState | null;
  /** Asked for `origin/feature/<issue>` when there is no local branch, or when the two differ. */
  readonly readBranch?: (projectPath: string, branch: string) => Promise<DerivedBranchState | null>;
  readonly specExists: boolean;
  /** An accepted start produced no agent (`work-start-state.ts`): the plan says `running`, and nothing runs. */
  readonly startMissing: boolean;
}): Promise<StartFacts> {
  const { issueId, projectPath, specExists } = input;
  if (!input.open || input.hasPr || input.hasLivePane) return { specExists };
  const started = (status: string | null | undefined): boolean => !input.startMissing && STARTED_STATUSES.has(status ?? '');

  const issueBranch = `feature/${issueId.toLowerCase()}`;
  const readFetched = async () => await input.readBranch?.(projectPath, `origin/${issueBranch}`) ?? null;
  const status = await workspacePlanStatus(issueId, join(projectPath, 'workspaces', issueBranch.replace('/', '-')));
  // A plan made on another machine can be on a fetched branch that has no local copy.
  const branch = input.branch ?? (status === undefined ? await readFetched() : null);
  if (!branch || branch.aheadOfMain <= 0) {
    // A plan home that is a repository of its own has the plan's branch; the project folder has none, or is no repository.
    const elsewhere = status === undefined && resolvePlanHome(projectPath) !== projectPath ? await readBranchPlan(projectPath, issueId) : null;
    if (elsewhere?.kind === 'found') return { specExists: true, planStarted: started(elsewhere.plan.doc.plan.status) };
    return { specExists, planStarted: started(status) };
  }

  const [holds, onBranch] = await Promise.all([
    commitsOn(projectPath, branch, issueId),
    status === undefined ? readBranchPlan(projectPath, issueId) : null,
  ]);
  const found = onBranch?.kind === 'found' ? onBranch.plan.doc.plan.status : null;
  // Without its plan, a branch that is only on origin says no more than it did before: nothing.
  if (!input.branch && found === null) return { specExists };
  if (onBranch?.kind === 'unknown' || status === null) return { specExists };
  const facts: StartFacts = {
    specExists: specExists || found !== null,
    ...(holds === 'work' || holds === 'planning' ? { onlyPlanning: holds === 'planning' } : {}),
    planStarted: started(found ?? status),
  };
  if (!input.branch || input.branch.pushed || !facts.onlyPlanning || facts.planStarted) return facts;

  // Nothing here says that the work was started. Commits that were fetched and are not on the local branch can.
  const fetched = await readFetched();
  if (!fetched || fetched.aheadOfMain <= 0) return facts;
  const news = await commitsOn(projectPath, fetched, issueId, input.branch);
  if (news === 'nothing') return facts;
  if (news === 'work') return { ...facts, onlyPlanning: false };
  const fetchedPlan = news === 'planning' ? await readBranchPlan(projectPath, issueId, 'origin') : null;
  if (!fetchedPlan || fetchedPlan.kind === 'unknown') return { specExists: facts.specExists };
  return fetchedPlan.kind === 'found' ? { ...facts, planStarted: started(fetchedPlan.plan.doc.plan.status) } : facts;
}

export function _resetBranchWorkForTests(): void {
  branchLogs.clear();
}
