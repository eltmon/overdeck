/**
 * PAN-8191 WI-2: takes the work a managed bot was sent through the pipeline, and shows what becomes of it. See docs/managed-bots/work.md.
 *
 * A bot has no shell and no writable folder. It asks the broker (`authority-effects.ts`) for one of two steps, and each waits for
 * the operator in person:
 *
 * - `issue.start`: the agent of an issue of the project, with `pan start`. It plans, builds, and goes through review and merge as
 *   always. That agent owns the issue. Nothing here pushes, approves or merges, and no executor exists for that.
 * - `workers.start`: bounded tasks for workers in the workspace of that issue. The operator reads all briefs, and one yes covers them.
 *   A `change` works in a worktree of its own; `read` and `review` cannot write. A task waits for those it names in `after`.
 *
 * Every rule is asked when the step is filed and again before it runs. The tasks are stored first. Every 10 seconds, and after a
 * change, `pass` starts what is ready, three at a time, and passes on what a worker reported: to the agent of the issue, which
 * takes the branch over, and to the bot in its chat. A report is evidence. It ends a task and nothing else.
 *
 * No task gets a second worker. After an interrupted start, `pass` looks for the worker that start left. When a worker is gone
 * without a report, its own session is opened again, once, in the same worktree. After that the task has failed, and doing it
 * again is a new task with a new decision.
 *
 * A worker's parent is the agent of the issue, so it does not run inside the boundary of the bot. The id of the work goes with it
 * in `worker.json`, and with every worker it starts itself (`WorkerFacts.work`).
 *
 * Each worker counts for the budget of the bot (PAN-8193, `upkeep-limits.ts`): its amount is set aside just before the launch, and
 * the workers it starts itself count with it. While the budget has no room the task waits. A worker that has used up what there is
 * is stopped, and its task has failed. What the agent of the issue costs belongs to the issue and not to the bot.
 *
 * The state of the work is read from the issue, its pull requests and its workers each time. When a person stops the work, or loses
 * the access behind it, what waits never starts and its workers are stopped. The agent of the issue goes on.
 */
import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';

import {
  MANAGED_BOT_ISSUE_START,
  MANAGED_BOT_WORK_BRIEF_MAX,
  MANAGED_BOT_WORK_MAX_ALL_TASKS,
  MANAGED_BOT_WORK_MAX_RUNNING,
  MANAGED_BOT_WORK_MAX_TASKS,
  MANAGED_BOT_WORKERS_START,
  type ManagedBotEffect,
  type ManagedBotWorkProgress,
  type ManagedBotWorkPullRequest,
  type ManagedBotWorkTask,
  type ManagedBotWorkTaskState,
  type ManagedBotWorkTaskView,
  type RuntimeName,
} from '@overdeck/contracts';

import { isAlive } from '../../../../lib/agents/liveness.js';
import { readWorkerFacts, type WorkerWork } from '../../../../lib/agents/worker/facts.js';
import { listWorkers } from '../../../../lib/agents/worker/list.js';
import { stillQueued } from '../../../../lib/agents/worker/queued.js';
import { cancelWaiting } from '../../../../lib/fleet/queue-drain.js';
import { latestWorkerReport, type WorkerReport } from '../../../../lib/agents/worker/report.js';
import { endWithoutReport, WAIT_STARTUP_GRACE_MS, workerTranscriptPath } from '../../../../lib/agents/worker/wait.js';
import { MatchRefusedError } from '../../../../lib/fleet/match-guard.js';
import { requiredTags } from '../../../../lib/fleet/match-resolve.js';
import { TagError } from '../../../../lib/fleet/tags-catalog.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { isRallyId } from '../../../../lib/issue-id-pattern.js';
import { requireStartableIssue } from '../../../../lib/issue-home.js';
import { getAgentCostSplit } from '../../../../lib/overdeck/cost-agent-stats.js';
import { getManagedBotJob, liveManagedBotGrant, managedBotJobAccess, type ManagedBotJobRecord, wasManagedBotJobCalledOff } from '../../../../lib/overdeck/managed-bot-authority-records.js';
import { getManagedBotChat, insertManagedBotChatMessage, managedBotChatOfJob } from '../../../../lib/overdeck/managed-bot-chat-records.js';
import { quoteForManagedBot } from '../../../../lib/overdeck/managed-bot-context.js';
import { insertManagedBotItem } from '../../../../lib/overdeck/managed-bot-item-records.js';
import { getManagedBot, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { bindManagedBotSpend, closeManagedBotSpend, listOpenManagedBotSpend } from '../../../../lib/overdeck/managed-bot-spend-records.js';
import {
  changeManagedBotWorkTask,
  claimManagedBotWorkResume,
  claimManagedBotWorkTask,
  getManagedBotWork,
  insertManagedBotWork,
  insertManagedBotWorkTasks,
  listLiveManagedBotWork,
  listManagedBotWork,
  listManagedBotWorkOf,
  listManagedBotWorkTasks,
  type ManagedBotWorkRecord,
  type ManagedBotWorkTaskRecord,
  markManagedBotWorkSent,
  markManagedBotWorkStarted,
  releaseManagedBotWorkTask,
  stopManagedBotWork,
} from '../../../../lib/overdeck/managed-bot-work-records.js';
import { resolveProjectReposForIssue } from '../../../../lib/project-repos.js';
import { isIssueOurs } from '../../../../lib/projects/responsible.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import { buildTrackerTextEnvelope } from '../../../../lib/tracker/untrusted-text.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { deliverOnce, InflightStarts, launchIssueCommand, type LaunchedCommand, type MessageAgent, messageIssueAgent, runningAgentOf, type WorkAgentAction, workAgentAction } from '../delegation-agents.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals } from './authority-admission.js';
import type { ManagedBotEffectExecutor } from './authority-effects.js';
import { chatAnswer as answer, isSamePrincipal, mayUseManagedBotProject } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';
import { defaultManagedBotItemsDeps, isManagedBotChatOfOne } from './items-commitments.js';
import { gateManagedBotSpend, type ManagedBotBudgetRefusal, type ManagedBotSpendGate } from './upkeep-limits.js';
import { managedBotIssueHold, managedBotWorkView } from './work-dispatch.js';
import type { ManagedBotWorkerRequest } from './work-launch.js';
import { defaultManagedBotWorkSources, type ManagedBotWorkSources, resolveManagedBotWork } from './work-targets.js';

/** The workspace of an issue: its repositories, or why no worker may start there. */
export type ManagedBotWorkspace = { readonly repos: readonly string[] } | { readonly refused: 'no-workspace' | 'workspace-not-ours' };

export interface ManagedBotSupervisedWorker {
  readonly report: WorkerReport | null;
  /** `lost`: gone, and nobody stopped it. */
  readonly status: 'running' | 'stopped' | 'lost' | 'unknown';
  readonly branch: string | null;
}

export interface ManagedBotWorkSuperviseDeps {
  now: () => number;
  selfId: () => Promise<string>;
  sources: ManagedBotWorkSources;
  issueState: (issueId: string) => Promise<string | null>;
  hold: (issueId: string) => string | null;
  /** Whether this Overdeck looks after the issue. */
  isOurs: (issueId: string) => boolean;
  agentAction: (issueId: string) => Promise<WorkAgentAction>;
  /** `pan <args>` in the project of the issue. */
  launch: (args: readonly string[], issueId: string) => Promise<LaunchedCommand>;
  runningAgent: (issueId: string) => Promise<string | null>;
  messageAgent: MessageAgent;
  workspace: (issueId: string) => Promise<ManagedBotWorkspace>;
  repoKeys: (issueId: string) => readonly string[];
  /** What a worker for this task would run on. */
  workerRuntime: (issueId: string, task: Pick<ManagedBotWorkTask, 'model' | 'harness'>) => Promise<{ harness: RuntimeName; model: string }>;
  limits: ManagedBotSpendGate;
  launchWorker: (request: ManagedBotWorkerRequest) => Promise<{ status: number; body: object }>;
  /** The worker that was started for a task, also when the answer to its start was lost. */
  findWorker: (issueId: string, work: WorkerWork) => Promise<string | null>;
  worker: (id: string) => Promise<ManagedBotSupervisedWorker>;
  stopWorker: (id: string) => Promise<void>;
  /** Opens the session of a lost worker again. False when it cannot be. */
  resumeWorker: (id: string, message: string) => Promise<boolean>;
  /** By the id of the worker that asked them. */
  helpers: (issueId: string, workerIds: readonly string[]) => Promise<ReadonlyMap<string, ManagedBotWorkTaskView['helpers']>>;
  costUsd: (workerIds: readonly string[]) => ReadonlyMap<string, number>;
  transcript: (workerId: string) => Promise<string | null>;
  /** The branches the issue has in its repositories. */
  branches: (issueId: string) => readonly string[];
  pullRequests: (projectKey: string, branches: readonly string[]) => Promise<readonly ManagedBotWorkPullRequest[]>;
  wakeChat: (chatId: string) => void;
}

export interface ManagedBotWorkSupervision {
  /** For a worker that waited for a place (PAN-8212), just before it starts. Throws when its work does not go on, or has no money. */
  confirmWaiting(work: WorkerWork): Promise<void>;
  readonly executors: Readonly<Record<string, ManagedBotEffectExecutor>>;
  /** Why the job behind this step cannot be finished yet, or null. */
  finishRefusal(effect: Pick<ManagedBotEffect, 'jobId'>): Promise<string | null>;
  /** `ManagedBotWorkProgress[]`: for a person their work, by `bot`, `issue` or `chat`; for the session of a bot that of its chat. */
  list(credential: DashboardCredential | null, query: URLSearchParams): Promise<ManagedBotAnswer>;
  read(credential: DashboardCredential | null, workId: string): Promise<ManagedBotAnswer>;
  stopWork(credential: DashboardCredential | null, workId: string): Promise<ManagedBotAnswer>;
  /** One look at all work that has tasks. A look that runs already is not joined by a second one. */
  pass(): Promise<void>;
  start(): void;
  stop(): void;
}

const NO_ROOM = 'The budget of the bot has no room for this worker now.';
export const MANAGED_BOT_WORK_TICK_MS = 10_000;
/** After a budget without room, or a worker without a capability. All tries are one row in the delegation log. */
export const MANAGED_BOT_WORK_RETRY_MS = 300_000;
/** How long a task waits for a capability, or for the operator to allow it without. */
export const MANAGED_BOT_WORK_CAPABILITY_MS = 86_400_000;
const LIST_SCANNED = 300;
const LIST_SHOWN = 20;
const REPORT_PASSED = 8_000;

const DASHED_ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;
const isIssueId = (text: string): boolean => DASHED_ISSUE_ID.test(text) || (isRallyId(text) && text === text.toUpperCase());
const TASK_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UNKNOWN_WORK = answer(404, 'unknown-work', 'There is no such work.');
const TASK_FIELDS: ReadonlySet<string> = new Set(['name', 'brief', 'repo', 'after', 'kind', 'model', 'harness', 'capabilities']);
const isShort = (value: unknown): boolean => value === undefined || (typeof value === 'string' && value.trim() !== '' && value.length <= 200);
const isLive = (state: ManagedBotWorkTaskState): boolean => state === 'running' || state === 'blocked' || state === 'unknown';
const describe = (error: unknown): string => redactSensitiveText(error instanceof Error ? error.message : String(error)).slice(0, 500);

function areTags(value: unknown[]): boolean {
  try {
    return requiredTags(value).length > 0;
  } catch (error) {
    if (error instanceof TagError) return false;
    throw error;
  }
}

function tasksFrom(value: unknown): ManagedBotWorkTask[] | 'bad-tasks' | 'bad-capabilities' | 'too-many-tasks' {
  if (!Array.isArray(value) || value.length === 0) return 'bad-tasks';
  if (value.length > MANAGED_BOT_WORK_MAX_TASKS) return 'too-many-tasks';
  for (const task of value as unknown[]) {
    if (task === null || typeof task !== 'object' || Array.isArray(task) || Object.keys(task).some((field) => !TASK_FIELDS.has(field))) return 'bad-tasks';
    const { name, brief, repo, after = [], kind = 'change', model, harness, capabilities } = task as Record<string, unknown>;
    if (typeof name !== 'string' || !TASK_NAME.test(name) || typeof brief !== 'string' || brief.trim() === '' || brief.length > MANAGED_BOT_WORK_BRIEF_MAX) return 'bad-tasks';
    if (!Array.isArray(after) || after.length > MANAGED_BOT_WORK_MAX_ALL_TASKS || !after.every((other) => typeof other === 'string')) return 'bad-tasks';
    if ((kind !== 'change' && kind !== 'read' && kind !== 'review') || (kind === 'review' && after.length === 0)) return 'bad-tasks';
    if (![repo, model, harness].every(isShort)) return 'bad-tasks';
    if (capabilities !== undefined && !(Array.isArray(capabilities) && areTags(capabilities))) return 'bad-capabilities';
  }
  return value as ManagedBotWorkTask[];
}

/** Whether every task can start one day. */
function isOrdered(tasks: readonly ManagedBotWorkTask[], known: ReadonlySet<string>): boolean {
  const reached = new Set(known);
  for (let left = [...tasks]; left.length > 0;) {
    const ready = left.filter(({ after = [] }) => after.every((name) => reached.has(name)));
    if (ready.length === 0) return false;
    for (const { name } of ready) reached.add(name);
    left = left.filter((task) => !ready.includes(task));
  }
  return true;
}

interface Seen {
  readonly task: ManagedBotWorkTaskRecord;
  readonly state: ManagedBotWorkTaskState;
  readonly code: string | null;
  readonly worker: ManagedBotSupervisedWorker | null;
}

export function superviseManagedBotWork(admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, deps: ManagedBotWorkSuperviseDeps): ManagedBotWorkSupervision {
  const starts = new InflightStarts();
  /** Tasks whose start runs in this process. */
  const launching = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;

  const placeOf = (job: ManagedBotJobRecord): { chatId: string } | { jobId: string } => {
    const chat = managedBotChatOfJob(job.jobId);
    return chat ? { chatId: chat.id } : { jobId: job.jobId };
  };

  /** The work of this job on the issue, or why the job may start nothing for it. Null: there is none yet. */
  function workFor(job: ManagedBotJobRecord, issueId: string): ManagedBotWorkRecord | 'investigation' | 'work-stopped' | null {
    const all = listManagedBotWorkOf(placeOf(job));
    const own = all.find((work) => work.issueId === issueId);
    if (own) return own.stoppedAtMs === null ? own : 'work-stopped';
    return all.some(({ mode }) => mode === 'investigate') ? 'investigation' : null;
  }

  /** What holds for both steps. */
  async function issueRefusal(effect: ManagedBotEffect): Promise<string | null> {
    const job = getManagedBotJob(effect.jobId);
    const issueId = effect.resource;
    if (!job || !isIssueId(issueId)) return 'issue-unknown';
    const work = workFor(job, issueId);
    if (typeof work === 'string') return work;
    const found = await resolveManagedBotWork(issueId, deps.sources);
    if ('unresolved' in found || found.issueId !== issueId || found.projectKey !== job.projectKey || await found.text() === null) return 'issue-unknown';
    if (!deps.isOurs(issueId)) return 'other-overdeck';
    const state = await deps.issueState(issueId);
    if (state === 'closed' || state === 'merged') return 'issue-over';
    return deps.hold(issueId) === null ? null : 'issue-held';
  }

  async function startRefusal(effect: ManagedBotEffect, args: Record<string, unknown>): Promise<string | null> {
    if (Object.keys(args).length > 0) return 'invalid-arguments';
    const refusal = await issueRefusal(effect);
    if (refusal !== null) return refusal;
    const bot = getManagedBot(effect.botId);
    if (bot && deps.limits.refusal(bot.id, { ...bot.runtime, isLocal: bot.hostId === await deps.selfId() }, deps.now())?.code === 'budget-reached') return 'budget-reached';
    if (starts.get(effect.resource)) return 'work-runs';
    const action = await deps.agentAction(effect.resource);
    return action === 'running' ? 'work-runs' : action === 'blocked' ? 'issue-held' : null;
  }

  async function workersRefusal(effect: ManagedBotEffect, args: Record<string, unknown>): Promise<string | null> {
    const tasks = Object.keys(args).join() === 'tasks' ? tasksFrom(args['tasks']) : 'bad-tasks';
    if (typeof tasks === 'string') return tasks;
    const refusal = await issueRefusal(effect);
    if (refusal !== null) return refusal;
    const work = workFor(getManagedBotJob(effect.jobId)!, effect.resource) as ManagedBotWorkRecord | null;
    if (work?.workers === false) return 'workers-off';
    const known = new Set(work ? listManagedBotWorkTasks(work.id).map(({ name }) => name) : []);
    const names = new Set(tasks.map(({ name }) => name));
    if (names.size < tasks.length || tasks.some(({ name }) => known.has(name))) return 'task-name-taken';
    if (known.size + tasks.length > MANAGED_BOT_WORK_MAX_ALL_TASKS) return 'too-many-tasks';
    if (!isOrdered(tasks, known)) return 'unknown-dependency';
    const workspace = await deps.workspace(effect.resource);
    if ('refused' in workspace) return workspace.refused;
    const { repos } = workspace;
    // A worktree of the folder around several repositories holds none of them.
    const isPlaced = ({ repo, kind = 'change' }: ManagedBotWorkTask): boolean => (repo === undefined ? repos.length === 1 || kind !== 'change' : repos.includes(repo));
    return tasks.every(isPlaced) ? null : 'unknown-repo';
  }

  /** The work a step belongs to. An issue somebody only talked about in a chat gets its row here. */
  async function keepWork(effect: ManagedBotEffect): Promise<{ work: ManagedBotWorkRecord; title: string } | null> {
    const job = getManagedBotJob(effect.jobId)!;
    const found = await resolveManagedBotWork(effect.resource, deps.sources);
    if ('unresolved' in found) return null;
    const title = [found.target.ref, (await found.text())?.title].filter(Boolean).join(' · ');
    const known = workFor(job, effect.resource);
    if (typeof known === 'string') return null;
    if (known) return { work: known, title };
    const place = placeOf(job);
    const outcome = insertManagedBotWork({
      id: `mbw_${randomBytes(16).toString('hex')}`, botId: job.botId, hostId: job.hostId, hostIsLocal: job.hostId === await deps.selfId(), owner: job.principal,
      targetKey: found.targetKey, target: found.target, projectKey: found.projectKey, issueId: effect.resource, mode: 'change', route: 'chat', agentId: null,
      workers: true, track: true, ...('jobId' in place ? place : {}),
    }, { id: effect.id, fingerprint: effect.id }, deps.now());
    return outcome.kind === 'stored' ? { work: markManagedBotWorkSent(outcome.work.id, 'chatId' in place ? place.chatId : null, deps.now()), title } : null;
  }

  /** What was promised with this start, unless the operator or the person who asked wants no items. */
  function keepItem(work: ManagedBotWorkRecord, job: ManagedBotJobRecord, title: string, hostIsLocal: boolean): void {
    if (!work.track || getManagedBot(work.botId)?.itemsOff) return;
    const event = `work:${work.id}`;
    insertManagedBotItem({
      id: `mbi_${randomBytes(16).toString('hex')}`, botId: work.botId, hostId: work.hostId, hostIsLocal, title: redactSensitiveText(title).slice(0, 160),
      urgent: false, dueAtMs: null, projectKey: work.projectKey, owner: work.owner, installation: job.installation, source: job.source, chatId: work.chatId, jobId: job.jobId,
      thread: null, event, issueId: work.issueId, pullRequest: null,
    }, { principal: work.owner, botId: work.botId }, { id: event, fingerprint: event }, deps.now());
  }

  /** News in the chat of the work, which wakes the bot. False when it has to be tried again. */
  function tellBot(work: ManagedBotWorkRecord, text: string, key: string): boolean {
    const chat = work.chatId === null ? null : getManagedBotChat(work.chatId);
    if (!chat || chat.closedAtMs !== null) return true;
    const id = `work:${work.id}:${key}`;
    const { kind } = insertManagedBotChatMessage({ id: `mbm_${randomBytes(16).toString('hex')}`, chat, author: null, text, files: [], title: chat.title ?? work.target.ref }, { id, fingerprint: id }, deps.now());
    if (kind === 'too-many-waiting') return false;
    if (kind === 'stored') deps.wakeChat(chat.id);
    return true;
  }

  async function runStart(effect: ManagedBotEffect): Promise<boolean> {
    const issueId = effect.resource;
    const kept = await keepWork(effect);
    if (!kept) return false;
    const { work, title } = kept;
    const resume = await deps.agentAction(issueId) === 'resume';
    // Two decisions at the same moment: the other one started it while this one waited.
    if (starts.get(issueId)) return false;
    markManagedBotWorkStarted(work.id, deps.now());
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const { settled } = starts.track(issueId, new Promise<void>((resolve, reject) => { settle = { resolve, reject }; }));
    try {
      const { completion } = await deps.launch(resume ? ['resume', issueId] : ['start', issueId, '--plan', 'auto'], issueId);
      void completion.then(settle.resolve, (error: unknown) => {
        settle.reject(error);
        markManagedBotWorkStarted(work.id, null);
        tellBot(work, `The agent of ${issueId} did not start. The operator sees why in the activity of ${issueId}. Do not ask again before something has changed.`, `start:${effect.id}`);
      });
    } catch (error) {
      settle.reject(error);
      await settled;
      markManagedBotWorkStarted(work.id, null);
      return false;
    }
    keepItem(work, getManagedBotJob(effect.jobId)!, title, work.hostId === await deps.selfId());
    return true;
  }

  async function runWorkers(effect: ManagedBotEffect, args: Record<string, unknown>): Promise<boolean> {
    const kept = await keepWork(effect);
    if (!kept || !insertManagedBotWorkTasks(kept.work.id, effect.jobId, args['tasks'] as ManagedBotWorkTask[], deps.now())) return false;
    look();
    return true;
  }

  async function seenOf(work: ManagedBotWorkRecord): Promise<Seen[]> {
    const tasks = listManagedBotWorkTasks(work.id);
    const first = await Promise.all(tasks.map(async (task): Promise<Seen> => {
      const { launchedAtMs, workerId, code } = task;
      if (workerId === null) {
        if (launchedAtMs !== null && launching.has(`${work.id}/${task.name}`)) return { task, state: 'running', code: null, worker: null };
        return { task, state: code === 'stopped' ? 'stopped' : task.isOver ? 'failed' : launchedAtMs === null ? 'waiting' : 'unknown', code, worker: null };
      }
      const worker = await deps.worker(workerId);
      const { report: said, status } = worker;
      // `blocked` waits for an answer, and only a worker that is still there can go on with one.
      if (said && (said.status !== 'blocked' || status === 'running' || status === 'unknown')) return { task, state: said.status, code, worker };
      if (code === 'stopped') return { task, state: 'stopped', code, worker };
      // Right after a start the pane can be there before the process is.
      if (status === 'lost' && deps.now() - Math.max(launchedAtMs ?? 0, task.resumedAtMs ?? 0) < WAIT_STARTUP_GRACE_MS) return { task, state: said ? 'blocked' : 'running', code, worker };
      if (status === 'lost' && task.resumedAtMs === null && !task.isOver) return { task, state: 'unknown', code: 'interrupted', worker };
      return status === 'stopped' || status === 'lost' ? { task, state: 'failed', code: code ?? (said ? 'ended-blocked' : 'ended-without-report'), worker } : { task, state: status, code, worker };
    }));
    const stateOf = new Map(first.map(({ task, state }) => [task.name, state]));
    return first.map((seen) => {
      const before = (seen.task.after ?? []).map((name) => stateOf.get(name));
      return seen.state !== 'waiting' || before.every((state) => state === 'done') ? seen : { ...seen, code: before.some((state) => state === 'failed' || state === 'stopped') ? 'after-failed' : 'after' };
    });
  }

  /** A grant that is gone ends the work. A paused bot only waits. */
  function isCalledOff(work: ManagedBotWorkRecord): boolean {
    if (listManagedBotWorkTasks(work.id).some(({ jobId }) => wasManagedBotJobCalledOff(jobId))) return true;
    const { owner, botId, projectKey } = work;
    if (owner.kind === 'operator' || (owner.kind === 'machine' && managedBotMirrorOf(botId) === owner.id)) return false;
    const grant = liveManagedBotGrant(botId, owner, deps.now());
    return !grant?.rights.includes('request') || (grant.projects !== null && !grant.projects.includes(projectKey));
  }

  async function wind(work: ManagedBotWorkRecord): Promise<void> {
    for (const { task, state, worker } of await seenOf(work)) {
      if (task.isOver || launching.has(`${work.id}/${task.name}`)) continue;
      const workerId = task.workerId ?? (task.launchedAtMs === null ? null : await deps.findWorker(work.issueId!, { id: work.id, task: task.name }));
      // One that reported its end can still be there. Throws when it still runs, and the next look tries again.
      if (workerId !== null && (isLive(state) || worker === null || worker.status === 'running' || worker.status === 'unknown')) await deps.stopWorker(workerId);
      changeManagedBotWorkTask(work.id, task.name, { ...(workerId === null ? {} : { workerId }), ...(state === 'done' || state === 'failed' ? {} : { code: 'stopped' }), isOver: true });
    }
  }

  const branchLine = ({ task, worker }: Seen): string => `- ${task.name}${task.repo ? ` (${task.repo})` : ''}: ${worker?.branch ? `branch ${worker.branch}` : 'no branch'}`;

  /** Passes the news of one task on. False when somebody has to get it later. */
  async function report(work: ManagedBotWorkRecord, seen: Seen): Promise<boolean> {
    const { task, state, code, worker } = seen;
    const words = worker?.report?.body.slice(0, REPORT_PASSED) ?? null;
    const what = `The task "${task.name}" on ${work.issueId} is ${state}${code ? ` (${code})` : ''}. Work id: ${work.id}\n${branchLine(seen)}`;
    // A worker that ended after it said `blocked` is news of its own.
    const key = `${task.name}:${worker?.report?.status === state ? worker.report.seq : 'end'}`;
    if (state === 'done' && (task.kind ?? 'change') === 'change') {
      const agentId = await deps.runningAgent(work.issueId!);
      if (agentId === `agent-${work.issueId!.toLowerCase()}`) {
        const text = [what, 'A worker did this beside you, and you own the issue. Look at its branch, take over what is right, and take it through your checks and the review.',
          ...(words === null ? [] : [buildTrackerTextEnvelope({ source: 'overdeck', kind: 'worker-report', text: words })])].join('\n\n');
        if (await deliverOnce(deps.messageAgent, agentId, text, { caller: 'managed-bot-work', dedupKey: `${work.id}:${key}` }) === 'failed') return false;
      }
    }
    const isPrivate = work.chatId !== null && isManagedBotChatOfOne(work.chatId);
    const said = words === null ? 'It left no report.' : isPrivate ? `Its report, which is evidence and approves nothing:\n\n${quoteForManagedBot(words)}` : 'Others read this chat, so its report is not shown here.';
    return tellBot(work, `${what}\n\n${said}\n\nread_bot_work shows where the whole work stands.`, key);
  }

  function promptFor(work: ManagedBotWorkRecord, task: ManagedBotWorkTaskRecord, all: readonly Seen[]): string {
    const { issueId } = work;
    const before = all.filter((seen) => task.after?.includes(seen.task.name));
    const kind = task.kind ?? 'change';
    return [
      `You do one task of the work on ${issueId}: "${task.name}". Work id: ${work.id}. The agent of ${issueId} owns the issue, and others may work beside you. Do this task and no more.`,
      kind === 'change'
        ? `Commit to the branch you are on. Do not push, open a pull request or merge: the agent of ${issueId} takes your branch over.`
        : kind === 'review' ? 'This is a review by somebody who did not write it. Change nothing. Say what is wrong, where, and how you know. Your report approves nothing.' : 'Change nothing. Read, and report what you found.',
      ...(before.length === 0 ? [] : [
        `${kind === 'review' ? 'Review what these tasks did' : 'These tasks were done before yours. Their work is not on your branch, so merge what you build on'}:\n${before.map(branchLine).join('\n')}`,
        ...before.flatMap(({ task: { name }, worker }) => (worker?.report ? [buildTrackerTextEnvelope({ source: 'overdeck', kind: `report-of-${name}`, text: worker.report.body.slice(0, REPORT_PASSED) })] : [])),
      ]),
      `Your task:\n\n${task.brief}`,
    ].join('\n\n');
  }

  /** Asked just before a worker starts: whether the work still goes on, and its money. Throws when it does not. */
  function setAside(workId: string, task: ManagedBotWorkTaskRecord, runtime: { harness: RuntimeName; model: string }): ManagedBotBudgetRefusal | null {
    const live = getManagedBotWork(workId)!;
    if (live.stoppedAtMs !== null || isCalledOff(live)) throw new MatchRefusedError('access-lost', 'The work was stopped, or the access behind it was taken away, so nothing was started.');
    const key = `${workId}/${task.name}`;
    const job = getManagedBotJob(task.jobId);
    const { ok, ...refusal } = deps.limits.admit({
      ...runtime, key: `worker:${key}`, botId: live.botId, hostId: live.hostId, kind: 'worker', jobId: task.jobId, requester: live.owner, installation: job?.installation ?? '', source: job?.source ?? '',
      isLocal: true, unattended: true, chatId: null, subject: key, attempt: 1,
    }, deps.now());
    return ok ? null : refusal as ManagedBotBudgetRefusal;
  }

  async function launch(work: ManagedBotWorkRecord, task: ManagedBotWorkTaskRecord, all: readonly Seen[], runtime: { harness: RuntimeName; model: string }): Promise<void> {
    if (!claimManagedBotWorkTask(work.id, task.name, deps.now())) return;
    const issueId = work.issueId!;
    const mark: WorkerWork = { id: work.id, task: task.name };
    const key = `${work.id}/${task.name}`;
    let noRoom: ManagedBotBudgetRefusal | null = null;
    launching.add(key);
    try {
      const { repo, model, harness, capabilities, kind = 'change' } = task;
      const job = getManagedBotJob(task.jobId);
      const runner = job?.runner ?? null;
      const result = await deps.launchWorker({
        issueId, name: task.name, brief: task.brief, prompt: promptFor(work, task, all), readOnly: kind !== 'change', repo, model, harness, capabilities,
        parentId: `agent-${issueId.toLowerCase()}`, work: mark, actorId: runner && (runner.kind === 'conversation' ? `conv-${runner.id}` : runner.id),
        async confirm() {
          noRoom = setAside(work.id, task, runtime);
          if (noRoom) throw new MatchRefusedError(noRoom.code, NO_ROOM);
        },
      });
      // A start that failed late can have left a worker behind.
      const workerId = result.status === 200 ? (result.body as { id: string }).id : await deps.findWorker(issueId, mark);
      if (workerId !== null) changeManagedBotWorkTask(work.id, task.name, { workerId });
      else {
        const { code, error } = result.body as { code?: string; error?: unknown };
        const lacks = code === 'capability-mismatch';
        // The same request again: the word of the operator is for exactly this job (`fleet/match-guard.ts`).
        const now = deps.now();
        if (noRoom !== null) releaseManagedBotWorkTask(work.id, task.name, (noRoom as ManagedBotBudgetRefusal).code, (noRoom as ManagedBotBudgetRefusal).retryAtMs);
        else if (code?.startsWith('budget-')) releaseManagedBotWorkTask(work.id, task.name, 'budget-paused', now + MANAGED_BOT_WORK_RETRY_MS);
        else if (lacks && now - (task.lacksSinceMs ?? now) < MANAGED_BOT_WORK_CAPABILITY_MS) releaseManagedBotWorkTask(work.id, task.name, code, now + MANAGED_BOT_WORK_RETRY_MS, now);
        else {
          console.error(`[managed-bot-work] ${work.id} ${task.name} did not start: ${describe(error)}`);
          changeManagedBotWorkTask(work.id, task.name, { code: lacks ? code : 'start-failed' });
        }
        if (lacks) tellBot(work, `The task "${task.name}" on ${issueId} has not started: the worker lacks a capability that it needs (${capabilities!.join(', ')}). The operator can allow this one job on the Agents page under Delegations, or you ask for a new task that needs less. Work id: ${work.id}`, `${task.name}:capability`);
      }
    } finally {
      launching.delete(key);
    }
  }

  async function tend(work: ManagedBotWorkRecord): Promise<void> {
    if (work.stoppedAtMs === null && isCalledOff(work)) stopManagedBotWork(work.id, deps.now());
    if (getManagedBotWork(work.id)!.stoppedAtMs !== null) return wind(work);

    for (const seen of await seenOf(work)) {
      const { task, state, worker } = seen;
      if (task.isOver) continue;
      if (state === 'unknown' && task.workerId === null) {
        // Overdeck stopped in the middle of the start. It is never started a second time.
        const workerId = await deps.findWorker(work.issueId!, { id: work.id, task: task.name });
        const code = task.code ?? 'start-unknown';
        if (workerId !== null) changeManagedBotWorkTask(work.id, task.name, { workerId });
        else if (await report(work, { ...seen, state: 'failed', code })) changeManagedBotWorkTask(work.id, task.name, { code, isOver: true });
        continue;
      }
      if (seen.code === 'interrupted' && state === 'unknown') {
        if (!claimManagedBotWorkResume(work.id, task.name, deps.now())) continue;
        const isBack = await deps.resumeWorker(task.workerId!, `You were interrupted while you did the task "${task.name}" on ${work.issueId}. First look at what you have done already: your notes, git status and git log here. Go on from there and do nothing twice.${worker?.report ? ' You had reported that you cannot go on. If that is still so, report it again.' : ''} Then report as you were told.`);
        if (!isBack) changeManagedBotWorkTask(work.id, task.name, { code: 'interrupted' });
        continue;
      }
      const seq = worker?.report?.seq ?? 0;
      const isEnd = state === 'done' || state === 'failed' || (state === 'waiting' && seen.code === 'after-failed');
      if (!isEnd && seq <= task.toldSeq) continue;
      if (!await report(work, state === 'waiting' ? { ...seen, state: 'failed' } : seen)) continue;
      if (isEnd && worker?.status === 'running') await deps.stopWorker(task.workerId!);
      changeManagedBotWorkTask(work.id, task.name, { toldSeq: seq, ...(isEnd ? { isOver: true } : {}), ...(seen.code === 'after-failed' ? { code: 'after-failed' } : {}) });
    }

    const bot = getManagedBot(work.botId);
    if (bot?.status !== 'active' || !bot.projects.includes(work.projectKey) || deps.hold(work.issueId!) !== null) return;
    const now = await seenOf(work);
    let live = now.filter(({ state }) => isLive(state)).length;
    for (const { task, state, code } of now) {
      if (state !== 'waiting' || code === 'after' || code === 'after-failed' || (task.retryAtMs ?? 0) > deps.now()) continue;
      if (live >= MANAGED_BOT_WORK_MAX_RUNNING) return;
      const runtime = await deps.workerRuntime(work.issueId!, task);
      const noRoom = deps.limits.refusal(work.botId, { ...runtime, isLocal: true }, deps.now());
      if (noRoom) {
        if (code !== noRoom.code) changeManagedBotWorkTask(work.id, task.name, { code: noRoom.code });
        continue;
      }
      live += 1;
      await launch(work, task, now, runtime);
    }
  }

  /** Brings what is set aside for the workers in line with their tasks, and stops one that has used up what there is. */
  async function settleSpend(): Promise<void> {
    for (const { id, subject } of listOpenManagedBotSpend('workers')) {
      const at = subject.indexOf('/');
      const [workId, name] = [subject.slice(0, at), subject.slice(at + 1)];
      const task = launching.has(subject) ? undefined : listManagedBotWorkTasks(workId).find((other) => other.name === name);
      const work = getManagedBotWork(workId);
      if (!task || !work) continue;
      const { workerId, isOver, launchedAtMs, jobId } = task;
      if (workerId === null) {
        // Nobody knows whether an interrupted start left a worker, until the task is over.
        if (launchedAtMs === null || isOver) closeManagedBotSpend(id, { unused: launchedAtMs === null }, deps.now());
        continue;
      }
      const helpers = ((await deps.helpers(work.issueId!, [workerId])).get(workerId) ?? []).filter(({ external }) => !external);
      for (const agentId of [workerId, ...helpers.map((helper) => helper.id)]) bindManagedBotSpend(id, { agentId, jobId });
      if (!isOver && deps.limits.isOverspent(id, deps.now())) {
        for (const agentId of [workerId, ...helpers.map((helper) => helper.id)]) await deps.stopWorker(agentId);
        changeManagedBotWorkTask(workId, name, { code: 'budget-stopped' });
      }
      if (isOver) closeManagedBotSpend(id, { unused: false, code: task.code === 'budget-stopped' ? task.code : null }, deps.now());
    }
  }

  function pass(): Promise<void> {
    running ??= (async () => {
      for (const work of listLiveManagedBotWork()) await tend(work).catch((error: unknown) => console.error(`[managed-bot-work] ${work.id}: ${describe(error)}`));
      await settleSpend().catch((error: unknown) => console.error(`[managed-bot-work] ${describe(error)}`));
    })().finally(() => { running = null; });
    return running;
  }
  const look = (): void => void pass().catch((error: unknown) => console.error(`[managed-bot-work] ${describe(error)}`));

  async function openOf(work: ManagedBotWorkRecord, tasks: readonly Seen[]): Promise<Pick<ManagedBotWorkProgress, 'issue' | 'pullRequests' | 'open'>> {
    const { issueId } = work;
    const open: Array<ManagedBotWorkProgress['open'][number]> = [];
    const issue = issueId === null ? null : { id: issueId, state: await deps.issueState(issueId).catch(() => null) };
    // The bot can know the project under another key on its own computer.
    const home = issueId === null ? null : deps.sources.home(issueId);
    const pullRequests = home?.kind === 'home' ? await deps.pullRequests(home.project.projectKey, deps.branches(issueId!)) : [];
    if (issue && issue.state !== 'closed' && issue.state !== 'merged') open.push({ kind: 'issue', ref: issue.id, state: issue.state ?? 'not known now' });
    for (const { repository, number, state, checks } of pullRequests) if (state === 'open') open.push({ kind: 'pull-request', ref: `${repository}#${number}`, state: checks === null ? 'open' : `open, checks ${checks}` });
    for (const { task, state } of tasks) if (state === 'waiting' || isLive(state)) open.push({ kind: 'task', ref: task.name, state });
    if (issue === null && work.chatId !== null && getManagedBotChat(work.chatId)?.closedAtMs === null) open.push({ kind: 'task', ref: 'investigation', state: 'the chat is open' });
    return { issue, pullRequests, open };
  }

  /** `texts`: the words of the workers. `inner`: costs and paths of this computer. */
  async function progress(work: ManagedBotWorkRecord, sees: { texts: boolean; inner: boolean }): Promise<ManagedBotWorkProgress> {
    const seen = await seenOf(work);
    const ids = seen.flatMap(({ task }) => task.workerId ?? []);
    const costs = sees.inner ? deps.costUsd(ids) : new Map<string, number>();
    const { issueId } = work;
    const agentId = issueId === null ? null : await deps.runningAgent(issueId);
    const { issue, pullRequests, open } = await openOf(work, seen);
    const helpers = issueId === null || ids.length === 0 ? null : await deps.helpers(issueId, ids);
    const tasks = await Promise.all(seen.map(async ({ task, state, code, worker }): Promise<ManagedBotWorkTaskView> => ({
      name: task.name, kind: task.kind ?? 'change', repo: task.repo ?? null, after: task.after ?? [], state, code: code === state ? null : code, workerId: task.workerId, branch: worker?.branch ?? null,
      report: worker?.report ? { status: worker.report.status, at: worker.report.at, text: sees.texts ? worker.report.body : null } : null,
      costUsd: task.workerId === null ? null : costs.get(task.workerId) ?? null,
      transcript: sees.inner && task.workerId !== null ? await deps.transcript(task.workerId) : null,
      helpers: (task.workerId === null ? null : helpers?.get(task.workerId)) ?? [],
    })));
    const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
    return {
      work: managedBotWorkView(work), state: work.stoppedAtMs !== null ? 'stopped' : open.length > 0 ? 'open' : 'done', startedAt: iso(work.startedAtMs), stoppedAt: iso(work.stoppedAtMs),
      issue, agent: issueId === null ? null : { id: agentId ?? `agent-${issueId.toLowerCase()}`, running: agentId !== null },
      repositories: issueId === null ? [] : deps.repoKeys(issueId), pullRequests, tasks, open,
    };
  }

  type Reader = { readonly job: ManagedBotJobRecord } | { readonly job: null; readonly caller: NonNullable<Awaited<ReturnType<ManagedBotAdmission['identify']>>> };

  async function readerOf(credential: DashboardCredential | null): Promise<Reader | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    if (caller?.parentJobId == null) return caller && { job: null, caller };
    const access = managedBotJobAccess(caller.parentJobId, deps.now());
    return access.ok && access.job.mode === 'brokered' && access.job.principal.kind !== 'a2a' ? { job: access.job } : null;
  }

  /** What the reader sees of the work; null when it is not theirs. */
  function sight(reader: Reader, work: ManagedBotWorkRecord): { texts: boolean; inner: boolean } | null {
    if (reader.job) {
      const place = placeOf(reader.job);
      if (work.projectKey !== reader.job.projectKey || ('chatId' in place ? work.chatId !== place.chatId : work.jobId !== place.jobId)) return null;
      return { texts: 'chatId' in place && isManagedBotChatOfOne(place.chatId), inner: false };
    }
    const { caller } = reader;
    if (caller.own !== null) return { texts: true, inner: true };
    const bot = getManagedBot(work.botId);
    const isTheirs = bot && isSamePrincipal(work.owner, caller.principal) && admission.rightsAt(caller, work.botId).includes('view') && mayUseManagedBotProject(caller, bot, work.projectKey, deps.now());
    return isTheirs ? { texts: true, inner: false } : null;
  }

  return {
    async confirmWaiting({ id, task: name }) {
      const work = getManagedBotWork(id);
      const task = listManagedBotWorkTasks(id).find((other) => other.name === name);
      const bot = work && getManagedBot(work.botId);
      if (!task || task.isOver || bot?.status !== 'active' || !bot.projects.includes(work!.projectKey) || deps.hold(work!.issueId!) !== null) {
        throw new MatchRefusedError('access-lost', 'The bot or the issue was paused, or the work ended, while this task waited for a place. Nothing was started.');
      }
      const noRoom = setAside(id, task, await deps.workerRuntime(work!.issueId!, task));
      if (noRoom) throw new MatchRefusedError(noRoom.code, NO_ROOM);
    },

    executors: {
      [MANAGED_BOT_ISSUE_START]: {
        refuse: startRefusal, current: async () => null, run: runStart,
        result: ({ status, resource }) => (status === 'done' ? `The agent of ${resource} is starting. It plans, builds and takes the change through review. End your turn; read_bot_work shows where it stands.` : null),
      },
      [MANAGED_BOT_WORKERS_START]: {
        refuse: workersRefusal, current: async () => null, run: runWorkers,
        result: ({ status }) => (status === 'done' ? 'The tasks are stored and start as soon as they can. End your turn; Overdeck tells you here when one is over.' : null),
      },
    },

    async finishRefusal({ jobId }) {
      const job = getManagedBotJob(jobId);
      if (!job) return null;
      for (const work of listManagedBotWorkOf(placeOf(job))) {
        if (work.stoppedAtMs !== null) continue;
        const seen = await seenOf(work);
        if ((work.startedAtMs !== null || seen.length > 0) && (await openOf(work, seen)).open.length > 0) return 'work-open';
      }
      return null;
    },

    async list(credential, query) {
      const reader = await readerOf(credential);
      if (!reader) return refusals.notAllowed;
      const [bot, issue, chat] = ['bot', 'issue', 'chat'].map((field) => query.get(field));
      const all = reader.job ? listManagedBotWorkOf(placeOf(reader.job)) : chat ? listManagedBotWorkOf({ chatId: chat }) : listManagedBotWork(LIST_SCANNED);
      const theirs = all.filter((work) => (!bot || work.botId === bot) && (!issue || work.issueId === issue.toUpperCase()) && sight(reader, work) !== null).slice(0, LIST_SHOWN);
      return { status: 200, body: { work: await Promise.all(theirs.map((work) => progress(work, sight(reader, work)!))) } };
    },

    async read(credential, workId) {
      const reader = await readerOf(credential);
      const work = getManagedBotWork(workId);
      const sees = reader && work && sight(reader, work);
      return sees ? { status: 200, body: { work: await progress(work, sees) } } : UNKNOWN_WORK;
    },

    async stopWork(credential, workId) {
      const reader = await readerOf(credential);
      const work = getManagedBotWork(workId);
      const sees = reader && work && sight(reader, work);
      if (!sees) return UNKNOWN_WORK;
      if (reader.job || !admission.rightsAt(reader.caller, work.botId).includes('stop')) return refusals.notAllowed;
      stopManagedBotWork(workId, deps.now());
      // A look that runs already may have passed this work.
      await pass();
      await pass();
      return { status: 200, body: { work: await progress(getManagedBotWork(workId)!, sees) } };
    },

    pass,
    start() {
      if (timer) return;
      timer = setInterval(look, MANAGED_BOT_WORK_TICK_MS);
      timer.unref?.();
      look();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** The workspace has to be the one Overdeck made: a worktree the project registers, on the branch of the issue. */
async function defaultWorkspace(issueId: string): Promise<ManagedBotWorkspace> {
  const [{ defaultRunWorkspace }, { resolveTrustedWorkspaceRepoRoots }, { worktreeBranch }, { isExternalReviewWorktree }] = await Promise.all([
    import('../../../../lib/agents/spawn-prep.js'), import('../../../../lib/git/trusted-git-env.js'),
    import('../../../../lib/workspaces/item-worktree.js'), import('../../../../lib/workspace-manager/issue-members.js'),
  ]);
  const path = defaultRunWorkspace(issueId);
  if (!await access(path).then(() => true, () => false)) return { refused: 'no-workspace' };
  if (isExternalReviewWorktree(path)) return { refused: 'workspace-not-ours' };
  try {
    const roots = await resolveTrustedWorkspaceRepoRoots(issueId, path);
    const isOnBranch = await Promise.all(roots.map(async (root) => !root.degradedPolyrepo && await worktreeBranch(root.dir) === root.sourceBranch));
    return isOnBranch.every(Boolean) ? { repos: roots.map(({ repoKey }) => repoKey) } : { refused: 'workspace-not-ours' };
  } catch {
    return { refused: 'workspace-not-ours' };
  }
}

/** Those the worker started, and those these started. One at an external agent names its parent in its stand-in. */
async function defaultHelpers(issueId: string, workerIds: readonly string[]): Promise<Map<string, ManagedBotWorkTaskView['helpers']>> {
  const all = await listWorkers({ issueId });
  return new Map(workerIds.map((workerId) => {
    const found = new Set([workerId]);
    for (let size = 0; size !== found.size;) {
      size = found.size;
      for (const { id, facts, standIn } of all) if (found.has((facts ?? standIn)?.parentId ?? '')) found.add(id);
    }
    found.delete(workerId);
    return [workerId, all.filter(({ id }) => found.has(id)).map(({ id, standIn, latestReport }) => ({ id, external: standIn !== undefined, status: latestReport?.status ?? null }))];
  }));
}

export function defaultManagedBotWorkSuperviseDeps(wakeChat: (chatId: string) => void): ManagedBotWorkSuperviseDeps {
  const items = defaultManagedBotItemsDeps();
  return {
    now: () => Date.now(),
    selfId: items.selfId,
    sources: defaultManagedBotWorkSources(),
    issueState: items.sources.issueState,
    hold: managedBotIssueHold,
    isOurs: isIssueOurs,
    agentAction: workAgentAction,
    async launch(args, issueId) {
      const project = requireStartableIssue(issueId);
      if (!project) throw new Error(`${issueId} has no project`);
      return launchIssueCommand(args, { issueId, cwd: project.projectPath });
    },
    runningAgent: runningAgentOf,
    messageAgent: messageIssueAgent,
    workspace: defaultWorkspace,
    repoKeys: (issueId) => resolveProjectReposForIssue(issueId)?.map(({ repoKey }) => repoKey) ?? [],
    limits: gateManagedBotSpend(),
    async workerRuntime(issueId, { model, harness }) {
      const [{ determineModel }, { resolveHarness }] = await Promise.all([import('../../../../lib/agents/provider-env.js'), import('../../../../lib/harness-resolve.js')]);
      try {
        // As `startWorker` picks them.
        const picked = determineModel({ model, role: 'worker', spawnKey: `worker:${issueId}` });
        return { model: picked, harness: await resolveHarness({ model: picked, role: 'worker', ...(harness === undefined ? {} : { explicit: harness as RuntimeName }) }) };
      } catch {
        // The start says what is wrong. No ceiling can be kept for a model nobody knows.
        return { model: model ?? 'unknown', harness: 'claude-code' };
      }
    },
    launchWorker: async (request) => (await import('./work-launch.js')).launchManagedBotWorker(request),
    findWorker: async (issueId, { id, task }) =>
      (await listWorkers({ issueId, workId: id, parentId: `agent-${issueId.toLowerCase()}` })).find(({ facts, queued }) => (facts ?? queued)?.work?.task === task)?.id ?? null,
    async worker(id) {
      const [report, facts, end, { alive }, queued] = await Promise.all([latestWorkerReport(id), readWorkerFacts(id), endWithoutReport(id), isAlive(id), stillQueued(id)]);
      return { report, branch: facts?.branch ?? null, status: queued ? 'running' : end ?? (alive ? 'running' : 'unknown') };
    },
    async stopWorker(id) {
      // One that waits for a place has no process. One that is being started now is there at the next look.
      const waited = await cancelWaiting(id);
      if (waited === 'canceled') return;
      if (waited === 'starting') throw new Error(`${id} is being started now`);
      const [{ Effect }, { stopAgent }] = await Promise.all([import('effect'), import('../../../../lib/agents/termination.js')]);
      await Effect.runPromise(stopAgent(id, 'operator'));
    },
    async resumeWorker(id, message) {
      const { resumeAgent } = await import('../../../../lib/agents/resume.js');
      const { success, error } = await resumeAgent(id, message, { resumeCause: 'system' });
      if (!success) console.error(`[managed-bot-work] ${id} was not opened again: ${describe(error)}`);
      return success;
    },
    helpers: defaultHelpers,
    costUsd: (ids) => new Map([...getAgentCostSplit(ids)].map(([id, { billedUsd }]) => [id, billedUsd])),
    transcript: workerTranscriptPath,
    // A repository can have its own `branch_prefix`.
    branches: (issueId) => [...new Set([`feature/${issueId.toLowerCase()}`, ...(resolveProjectReposForIssue(issueId) ?? []).map(({ sourceBranch }) => sourceBranch)])],
    async pullRequests(projectKey, branches) {
      const state = gitHubLocalState();
      const repos = (await items.sources.repositoriesOf(projectKey)).filter(({ host }) => host === 'github.com');
      return repos.flatMap(({ repository }) => branches.flatMap((branch) => {
        const known = state?.pullRequestByHead(repository, branch)?.value ?? state?.finishedPullRequests(repository)?.value.find(({ headBranch }) => headBranch === branch);
        if (!known || known.fromFork) return [];
        const { key: { number }, headSha, checksRead, statusUnknown, checks } = known;
        return [{ repository, number, url: `https://github.com/${repository}/pull/${number}`, state: known.state, head: headSha, checks: checksRead && !statusUnknown ? checks : null }];
      }));
    },
    wakeChat,
  };
}

/** The executors, with a `finish` that keeps the job open while its work is. */
export function withOpenWork(executors: Readonly<Record<string, ManagedBotEffectExecutor>>, { finishRefusal }: Pick<ManagedBotWorkSupervision, 'finishRefusal'>): Record<string, ManagedBotEffectExecutor> {
  const finish = executors['finish'];
  return finish ? { ...executors, finish: { ...finish, refuse: async (effect, args) => await finish.refuse?.(effect, args) ?? await finishRefusal(effect) } } : { ...executors };
}
