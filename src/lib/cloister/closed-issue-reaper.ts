import { Effect } from 'effect';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { listRunningAgents, stopAgent } from '../agents.js';
import { emitActivityEntry } from '../activity-logger.js';
import { AGENTS_DIR } from '../paths.js';
import type { KeptAnswers } from '../kept-answers.js';
import { listProjectsSync } from '../projects.js';
import { withoutResting } from '../projects/resting.js';
import { isRepositoryDeferred } from '../github-state/deferred.js';
import { isIssueOurs } from '../projects/responsible.js';
import { isIssueResting } from '../projects/resting-issue.js';
import { resolveProjectForIssue } from '../overdeck/issue-projects.js';
import { listLiveAgentIds, listLiveAgentPanes } from '../terminal-backends/inventory.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { CLOSED_LOOK_MS, isFolderKept, lookIfClosed, mayRun } from './closed-issue-recheck.js';
import { askTracker, forgetStopNotice, issueClosedNow, stopAnswer, tellWorkerPane } from './closed-issue-stop.js';
import { isNotedClosed } from './issue-closed.js';
import { readIssueStates, type IssueStates } from './issue-state-index.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { closedOutLately, forgetClosedOut } from '../lifecycle/closed-out-lately.js';
import { loadCloisterConfigSync } from './config.js';
import { reapIssueResidue, type ReapIssueResidueOptions } from './reap-issue-residue.js';
import {
  collectClosedIssueResidueSnapshot,
  createBranchRefIndex,
  hasClosedIssueResidue,
  issueDockerResidue,
} from './closed-issue-residue.js';
import { listFeatureDevnetIssueIds } from './merged-docker-reconcile.js';
import { issuesMark } from './repository-mark.js';
import { RALLY_ID } from '../issue-id-pattern.js';

// Sessions reaped by NAME as a backstop: inspect sessions never have agent
// state, and strike sessions can outlive their state entry (e.g. state already
// stopped or removed while the tmux session idles — PAN-1721).
function issueIdFromStatelessSession(sessionName: string): string | null {
  const match = sessionName.match(new RegExp(`^(?:inspect|strike)-(${RALLY_ID}|[a-z0-9]+-\\d+)(?:-|$)`, 'i'));
  return match ? match[1].toUpperCase() : null;
}

function issueIdFromFeatureWorkspace(entryName: string): string | null {
  const match = entryName.match(new RegExp(`^feature-(${RALLY_ID}|[a-z]+-\\d+)$`, 'i'));
  return match ? match[1].toUpperCase() : null;
}

function issueIdFromAgentDir(entryName: string): string | null {
  const match = entryName.match(new RegExp(`^agent-(${RALLY_ID}|[a-z]+-\\d+)$`, 'i'));
  return match ? match[1].toUpperCase() : null;
}

/**
 * PAN-5001: residue reaping keeps `agent-<issue>` directories (close-out
 * prunes caches, never state), so a closed issue stays in the passive scans
 * forever. Each scan asked the tracker again, and 400+ closed issues spent the
 * whole GitHub App REST quota. The passive scans skip an issue whose residue
 * this process reaped within this window; the running-agent loops still check
 * every tick, so a reopened issue's new agents are never touched. After it, the
 * folder is looked at first and GitHub at most once a day (`isCleanUpDue`).
 */
export const REAPED_RESIDUE_RECHECK_MS = 6 * 60 * 60 * 1000;
const residueReapedAt = new Map<string, number>();

/** `issues`: the mark of the repository's issues when the issue was reaped; null where there is none. */
export interface ReapedIssue { issues: string | null }

/** An entry counts by its age or by `issues`, which `KeptAnswers` cannot decide, so all have the same mark there. */
const REAPED = 'reaped';
let kept: Pick<KeptAnswers<ReapedIssue>, 'get' | 'set'> | null = null;
/** The issues whose kept entry was looked at in this process. */
const met = new Set<string>();

/**
 * PAN-7441: remember over a restart what was reaped, or a start asks the tracker about every closed issue with
 * something left. For the deacon only: the dashboard runs this module too, and one process writes a file. An entry
 * only ever makes the passive scans skip an issue; the loops over running agents and sessions do not read it.
 */
export function keepReapedIssues(store: typeof kept): void {
  kept = store;
}

/** When the clean-up of a ticket last asked its tracker. One that is not in here was never cleaned up, as far as is known. */
const askedAt = new Map<string, number>();

/** Forget every reaped-residue mark, as a restart does. Tests call this between cases. */
export function clearReapedResidueMemo(): void {
  residueReapedAt.clear();
  askedAt.clear();
  met.clear();
}

function issuesMarkOf(issueId: string): string | null {
  const github = resolveGitHubIssue(issueId);
  return (github.isGitHub ? issuesMark(`${github.owner}/${github.repo}`) : null) ?? null;
}

function rememberReaped(issueId: string): void {
  residueReapedAt.set(issueId, Date.now());
  askedAt.set(issueId, Date.now());
  met.add(issueId);
  kept?.set(issueId, REAPED, { issues: issuesMarkOf(issueId) });
}

/** Not met yet, and the turn of its repository has not come, so nobody can say what changed there. It is met later (PAN-7683). */
function waitsToBeMet(issueId: string): boolean {
  if (met.has(issueId)) return false;
  const github = resolveGitHubIssue(issueId);
  return github.isGitHub && isRepositoryDeferred(`${github.owner}/${github.repo}`);
}

/** At the first look after a start: what was reaped lately, or in a repository where no issue changed since, is still reaped. */
function meet(issueId: string): void {
  if (met.has(issueId)) return;
  met.add(issueId);
  const entry = kept?.get(issueId, REAPED);
  if (!entry) return;
  askedAt.set(issueId, entry.at);
  const { issues } = entry.value;
  if (Date.now() - entry.at < REAPED_RESIDUE_RECHECK_MS || (issues !== null && issues === issuesMarkOf(issueId))) residueReapedAt.set(issueId, Date.now());
}

function residueRecentlyReaped(issueId: string): boolean {
  if (waitsToBeMet(issueId)) return true;
  meet(issueId);
  const reapedAt = residueReapedAt.get(issueId);
  return reapedAt !== undefined && Date.now() - reapedAt < REAPED_RESIDUE_RECHECK_MS;
}

/** Live reads in one pass (PAN-7396). What is over goes to the next passes, a minute apart. */
export const LIVE_READS_PER_PASS = 5;
/** An issue the tracker gave no clear answer about is asked again after this, so that a few of them do not use up every pass. */
export const UNCLEAR_RETRY_MS = 10 * 60_000;
const unclearUntil = new Map<string, number>();

/** What one pass knows. The dashboard was asked once; the tracker is asked for the issues that look closed. */
interface PassChecks {
  /** null: the dashboard did not answer, so this pass finds nothing closed. */
  states: IssueStates | null;
  liveReads: number;
  answers: Map<string, Promise<boolean>>;
}

/** An issue the dashboard calls open is not asked about, whatever Overdeck noted: in shadow mode it stays open on purpose. */
async function looksClosed(issueId: string, states: IssueStates | null): Promise<boolean> {
  if (states === null) return false;
  const known = states.get(issueId) ?? 'unknown';
  return known === 'closed' || (known === 'unknown' && await isNotedClosed(issueId));
}

async function isClosedIssue(issueId: string, checks: PassChecks): Promise<boolean> {
  let promise = checks.answers.get(issueId);
  if (!promise) {
    promise = (async () => {
      const candidate = await looksClosed(issueId, checks.states);
      if (candidate && (checks.liveReads >= LIVE_READS_PER_PASS || Date.now() < (unclearUntil.get(issueId) ?? 0))) return false;
      return issueClosedNow(issueId, {
        maybeClosed: async () => candidate,
        // Counted here: an issue that needs no question must not use up a read.
        liveState: async () => {
          checks.liveReads += 1;
          unclearUntil.set(issueId, Date.now() + UNCLEAR_RETRY_MS);
          const state = await askTracker(issueId);
          unclearUntil.delete(issueId);
          return state;
        },
      });
    })();
    checks.answers.set(issueId, promise);
  }
  return promise;
}

/**
 * The residue reaper closes every pane of the issue. A `pan spawn` worker has a
 * pane named `<issue>-<item>` and no agent record, so only its pane says that it
 * works (PAN-7311). An unreadable pane list holds nothing back: panes are then
 * not closed either.
 */
async function workerWasOnlyTold(issueId: string, spared: SparedIssues): Promise<boolean> {
  const prefix = `${issueId.toLowerCase()}-`;
  const workers = ((await listLiveAgentPanes()) ?? []).filter((pane) => pane.agentId.toLowerCase().startsWith(prefix));
  for (const { agentId, paneId, state } of workers) {
    // One that was told and is idle now keeps the rest of its notice.
    const answer = await stopAnswer(agentId, issueId, {
      idleMs: () => (state === 'working' ? 0 : null),
      tellWorker: (message) => tellWorkerPane(paneId, message),
    });
    if (answer === 'later') spared.add(issueId);
  }
  if (spared.has(issueId)) return true;
  for (const { agentId } of workers) forgetStopNotice(agentId);
  return false;
}

async function reapClosedIssueResidue(
  projectPath: string,
  issueId: string,
  actions: string[],
  reapedIssueKeys: Set<string>,
  spared: SparedIssues,
  options?: ReapIssueResidueOptions,
): Promise<void> {
  const key = `${projectPath}:${issueId}`;
  if (reapedIssueKeys.has(key) || await workerWasOnlyTold(issueId, spared)) return;
  reapedIssueKeys.add(key);
  const merged = closedOutLately(issueId);
  forgetClosedOut(issueId);
  actions.push(...await reapIssueResidue(projectPath, issueId, merged ? { ...options, readPullRequest: async () => merged } : options));
  rememberReaped(issueId);
}

/**
 * PAN-7767: whether a later clean-up of a closed ticket has something to do, of which nothing runs. The folder is looked at
 * first. Only when nothing keeps it GitHub is asked, once a day and with a look.
 */
async function isCleanUpDue(projectPath: string, issueId: string, askedLast: number, checks: PassChecks): Promise<boolean> {
  if (checks.liveReads >= LIVE_READS_PER_PASS || Date.now() < (unclearUntil.get(issueId) ?? 0)) return false;
  if (!await looksClosed(issueId, checks.states)) return false;
  if (await isFolderKept(projectPath, issueId) || Date.now() - askedLast < CLOSED_LOOK_MS) {
    // Until the next check of the folder. When GitHub was asked last stays as it is.
    residueReapedAt.set(issueId, Date.now());
    return false;
  }
  checks.liveReads += 1;
  // A refused look, no answer and "open" say nothing that is kept: it is asked again later.
  unclearUntil.set(issueId, Date.now() + UNCLEAR_RETRY_MS);
  if (await lookIfClosed(issueId) !== 'closed') return false;
  unclearUntil.delete(issueId);
  return true;
}

async function reapResolvedIssueResidue(
  issueId: string,
  actions: string[],
  reapedIssueKeys: Set<string>,
  spared: SparedIssues,
  options?: ReapIssueResidueOptions,
): Promise<void> {
  const project = resolveProjectForIssue(issueId);
  if (!project) {
    // Nothing on disk to reap without a project; still remember the closed
    // issue so the passive scans stop asking the tracker about it (PAN-5001).
    rememberReaped(issueId);
    return;
  }
  await reapClosedIssueResidue(project.path, issueId, actions, reapedIssueKeys, spared, options);
}

/** What a closed ticket of a resting project left waits until the project wakes up (PAN-7684). */
function listConfiguredProjects(): Array<{ path: string }> {
  try {
    return withoutResting(listProjectsSync()).map(({ config }) => ({ path: config.path }));
  } catch {
    return [];
  }
}

function listDirectoryNames(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Issues whose agent was told and is stopped at a later look: their panes, containers and files wait with it. */
type SparedIssues = Set<string>;

/** What is asked about one closed issue is one piece of work (PAN-7520). */
const asCleanUp = <T>(issueId: string, run: () => Promise<T>): Promise<T> => withGitHubEvent('clean-up', issueId.toUpperCase(), run);

async function stopClosedAgent(agentId: string, issueId: string, actions: string[], spared: SparedIssues): Promise<void> {
  const answer = await stopAnswer(agentId, issueId);
  if (answer === 'later') spared.add(issueId);
  if (answer !== 'stop') return;
  await Effect.runPromise(stopAgent(agentId));
  forgetStopNotice(agentId);
  const action = `Reaped ${agentId} — parent issue ${issueId} is closed`;
  actions.push(action);
  console.log(`[deacon] ${action}`);
  emitActivityEntry({
    source: 'cloister',
    level: 'info',
    audience: 'diagnostic',
    issueId,
    message: `[deacon] reaped ${agentId} — parent issue ${issueId} is closed`,
  });
}

/**
 * PAN-1908: reactive closed-issue reaper. When an issue is closed, stop all
 * running agents and stateless sessions belonging to it without scanning the
 * full agent table or tmux session list.
 */
export async function handleIssueStatusChangedClosed(issueId: string): Promise<string[]> {
  const upperIssueId = issueId.trim().toUpperCase();
  if (!upperIssueId) return [];
  return asCleanUp(upperIssueId, () => handleClosedIssue(upperIssueId));
}

async function handleClosedIssue(upperIssueId: string): Promise<string[]> {
  // PAN-7850: the dashboard that is responsible for the issue cleans up.
  if (!isIssueOurs(upperIssueId)) return [];
  // Guard against spurious events: only act when the tracker says closed (PAN-7311). The event itself is
  // the reason to ask; the polled issues may not have caught up with it.
  if (!await issueClosedNow(upperIssueId, { maybeClosed: async () => true })) return [];

  const actions: string[] = [];
  const reapedAgentIds = new Set<string>();
  const reapedIssueKeys = new Set<string>();
  const spared: SparedIssues = new Set();

  // Stop running agents for this issue.
  const agents = await Effect.runPromise(listRunningAgents());
  for (const agent of agents) {
    if (agent.status === 'stopped' || agent.status === 'error') continue;
    const agentIssueId = (agent.issueId ?? '').trim().toUpperCase();
    if (agentIssueId !== upperIssueId) continue;

    await stopClosedAgent(agent.id, upperIssueId, actions, spared);
    reapedAgentIds.add(agent.id);
  }

  // Stop stateless inspect/strike sessions for this issue.
  // PAN-3917: the by-name backstop reads the SELECTED backend's inventory; a
  // tmux census sees nothing under Herdr. An unreadable inventory skips it.
  const sessionNames = (await listLiveAgentIds()) ?? [];
  for (const sessionName of sessionNames) {
    if (reapedAgentIds.has(sessionName)) continue;
    const sessionIssueId = issueIdFromStatelessSession(sessionName);
    if (sessionIssueId !== upperIssueId) continue;

    await stopClosedAgent(sessionName, upperIssueId, actions, spared);
    reapedAgentIds.add(sessionName);
  }

  // The patrol takes over what waits for a told agent.
  if (!spared.has(upperIssueId)) await reapResolvedIssueResidue(upperIssueId, actions, reapedIssueKeys, spared);
  return actions;
}

/**
 * PAN-1908: keep a thin table+session safety net for dropped closed-issue
 * events. The primary path is reactive via handleIssueStatusChangedClosed.
 */
/**
 * PAN-4264: the deacon's 60-second reaper is a non-essential GitHub caller
 * (`close-out`); during a quota pause its tracker reads are skipped and the
 * issue is treated as not closed. `closeOut()` and `pan close` call the same
 * readers outside this context and stay essential.
 */
export function reconcileClosedIssueAgents(): Promise<string[]> {
  return withGitHubCaller('close-out', reconcileClosedIssueAgentsMetered);
}

async function reconcileClosedIssueAgentsMetered(): Promise<string[]> {
  const actions: string[] = [];
  const reapedAgentIds = new Set<string>();
  const closedIssueIds = new Set<string>();
  const reapedIssueKeys = new Set<string>();
  const spared: SparedIssues = new Set();
  const agents = (await Effect.runPromise(listRunningAgents())).filter((agent) => agent.status !== 'stopped' && agent.status !== 'error' && (!agent.issueId || isIssueOurs(agent.issueId)));
  // PAN-3917: the by-name backstop reads the SELECTED backend's inventory; a
  // tmux census sees nothing under Herdr. An unreadable inventory skips it.
  const liveIds = await listLiveAgentIds();
  const sessionNames = [...liveIds ?? []].filter((name) => {
    const issueId = issueIdFromStatelessSession(name);
    return !issueId || isIssueOurs(issueId);
  });
  // PAN-6066: one Docker snapshot, one session list and one `git for-each-ref`
  // per project answer "does this issue have residue?" for the whole pass,
  // instead of a tracker read and merge check for every `agent-<issue>` dir.
  const residue = await collectClosedIssueResidueSnapshot(sessionNames);
  // With the sessions of tmux, whatever the selected backend is.
  const liveNames = liveIds && new Set([...liveIds, ...agents.map((agent) => agent.id), ...residue.sessionNames]);
  // PAN-7991: a branch is something to clean up only when the reaper may delete it; else every closed issue has one for good.
  const hasBranch = loadCloisterConfigSync().close_out?.delete_feature_branch ? createBranchRefIndex() : async () => false;
  const reapOptions = (issueId: string): ReapIssueResidueOptions => ({
    dockerResidue: issueDockerResidue(residue, issueId),
    silentWhenNothingDone: true,
  });

  const workspaces = listConfiguredProjects().flatMap((project) => listDirectoryNames(join(project.path, 'workspaces')).flatMap((entryName) => {
    const issueId = issueIdFromFeatureWorkspace(entryName);
    return issueId && !residueRecentlyReaped(issueId) && isIssueOurs(issueId) ? [{ project, issueId }] : [];
  }));
  const agentDirs: Array<{ project: { path: string }; issueId: string }> = [];
  for (const entryName of listDirectoryNames(AGENTS_DIR)) {
    const issueId = issueIdFromAgentDir(entryName);
    if (!issueId || residueRecentlyReaped(issueId) || isIssueResting(issueId) || !isIssueOurs(issueId)) continue;
    const project = resolveProjectForIssue(issueId);
    if (!project) continue; // PAN-6066 D8: nothing on disk can be reaped without a project.
    if (await hasClosedIssueResidue(residue, hasBranch, project.path, issueId)) agentDirs.push({ project, issueId });
  }
  // PAN-3917 FR-11: the reaper's trigger is the tracker saying "closed". The
  // merged-PR half of the devnet sweep is host hygiene on a Docker resource and
  // runs on its own interval in hygiene-scheduler.ts (merged-docker-reconcile.ts).
  const devnetIssueIds = ((await listFeatureDevnetIssueIds()) ?? []).filter((issueId) => !residueRecentlyReaped(issueId) && !isIssueResting(issueId) && isIssueOurs(issueId));

  const checks: PassChecks = {
    states: await readIssueStates([
      ...agents.map((agent) => agent.issueId ?? ''),
      ...sessionNames.map((name) => issueIdFromStatelessSession(name) ?? ''),
      ...workspaces.map(({ issueId }) => issueId),
      ...agentDirs.map(({ issueId }) => issueId),
      ...devnetIssueIds,
    ]),
    liveReads: 0,
    answers: new Map(),
  };

  for (const agent of agents) {
    const issueId = (agent.issueId ?? '').trim().toUpperCase();
    if (!issueId) continue;

    await asCleanUp(issueId, async () => {
      if (!await isClosedIssue(issueId, checks)) return;

      await stopClosedAgent(agent.id, issueId, actions, spared);
      reapedAgentIds.add(agent.id);
      closedIssueIds.add(issueId);
    });
  }

  for (const sessionName of sessionNames) {
    if (reapedAgentIds.has(sessionName)) continue;

    const issueId = issueIdFromStatelessSession(sessionName);
    if (!issueId) continue;

    await asCleanUp(issueId, async () => {
      if (!await isClosedIssue(issueId, checks)) return;

      await stopClosedAgent(sessionName, issueId, actions, spared);
      reapedAgentIds.add(sessionName);
      closedIssueIds.add(issueId);
    });
  }

  for (const issueId of closedIssueIds) {
    if (spared.has(issueId)) continue;
    await asCleanUp(issueId, async () => {
      await reapResolvedIssueResidue(issueId, actions, reapedIssueKeys, spared, reapOptions(issueId));
    });
  }

  for (const { project, issueId } of [...workspaces, ...agentDirs]) {
    if (spared.has(issueId) || residueRecentlyReaped(issueId)) continue;
    const askedLast = askedAt.get(issueId);
    const isLater = askedLast !== undefined && !mayRun(issueId, issueDockerResidue(residue, issueId), liveNames);
    // Its look stands outside of the event, or it would count as work.
    if (isLater && !await isCleanUpDue(project.path, issueId, askedLast, checks)) continue;
    await asCleanUp(issueId, async () => {
      if (!isLater && !await isClosedIssue(issueId, checks)) return;
      await reapClosedIssueResidue(project.path, issueId, actions, reapedIssueKeys, spared, reapOptions(issueId));
    });
  }

  for (const issueId of devnetIssueIds) {
    if (spared.has(issueId) || residueRecentlyReaped(issueId)) continue;
    await asCleanUp(issueId, async () => {
      if (!await isClosedIssue(issueId, checks)) return;
      await reapResolvedIssueResidue(issueId, actions, reapedIssueKeys, spared, reapOptions(issueId));
    });
  }

  return actions;
}
