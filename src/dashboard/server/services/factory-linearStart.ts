/**
 * The Linear delegation handler (PAN-6147 WI-6 to WI-8, FR-1, FR-2, FR-4, FR-5).
 *
 * PAN-6146's intake decodes each Linear Agent Session event and calls this handler for `run`
 * effects only. `install(view)` grants `start`, `stop` and `steer` when the operator turned on
 * `integrations.linear.delegation` in the global config (D-15, D-16); otherwise every Linear
 * command stays a recorded `dashboard` request, as PAN-6146 shipped (FR-3).
 *
 * `start` (a `created` session):
 * 1. The identifier must parse as `LETTERS-NUMBER`.
 * 2. The delegate check (D-5): Linear must name Overdeck's app user as the issue's delegate. A
 *    mention starts nothing and gets a fixed response.
 * 3. A mapped team (some project claims the prefix) must resolve to the Linear tracker (D-11), then
 *    starts like `pan start <ID> --plan auto`, resumes like `pan resume <ID>`, or joins an agent
 *    that is already running (D-19). An unmapped team gets a `select` question listing the
 *    projects that can take Linear issues (D-6, D-9, D-12).
 *
 * `steer` (a reply in the session): while the session waits for its project question, a reply that
 * names an eligible project binds the team key to it and starts the issue there (D-6, D-10, D-13).
 * Any other reply gets a fixed response until PAN-6149 passes replies to the agent (D-14).
 *
 * `stop`: a session of the issue's active run stops that run like `pan kill <ID>` (workspace and
 * branch kept), and when the kill exits 0 the run and every session in it become `stopped`. A stop
 * from any other session stops nothing, so a late stop cannot touch a later run (D-8). A stop while
 * the project question is open cancels it. A stop that arrives while a `pan start` or `pan resume`
 * this handler launched is still running waits for it to exit before it kills, because a kill that
 * runs first finds no agent, exits 0, and the start then brings the agent up (`LinearInflightStarts`).
 *
 * Processes start only through `launchPanCommandDetached` (D-1). `handle` awaits the spawn, never
 * the command's completion (D-3): a follower posts the outcome later. `handle` returns `retry` only
 * while every side effect so far is an idempotent upsert of the same session record (D-4).
 *
 * Logs carry one line per command, `[linear-agent] <deliveryId> <outcome>`: never an identifier,
 * a title, a name, reply text, a token or Linear's error text (D-17).
 */
import type { DelegationCommand, DelegationEffect, IntegrationInstallView } from '@overdeck/contracts';

import { isAlive } from '../../../lib/agents/liveness.js';
import { launchPanCommandDetached } from '../../../lib/composer-commands/detached.js';
import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import { listProjectsAsync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { getWorkAgentLifecycleState } from '../../../lib/work-agent-lifecycle.js';
import type {
  IntegrationHandler,
  IntegrationHandlerContext,
  IntegrationHandlerOutcome,
  IntegrationInstallOptions,
} from './integration-handlers.js';
import { IntegrationRequestError } from './integration-requests.js';
import type { IntegrationTokens } from './integration-tokens.js';
import { createLinearAgentApi, LinearApiError, type LinearActivity, type LinearAgentApi } from './linear-agent-api.js';
import {
  bindIssuePrefix,
  eligibleProjects,
  matchProjectAnswer,
  projectOptions,
  rankProjects,
  repositoryCandidates,
  type BindResult,
  type ProjectEntry,
} from './linear-project-choice.js';
import type { LinearSessionRecord, LinearSessionState, LinearSessionStore } from './linear-sessions.js';

/** Seconds the directory waits before re-sending a command that met a transient Linear failure (D-4). */
export const LINEAR_RETRY_AFTER_SECONDS = 60;

export const startingThought = (id: string, projectName: string): string => `Starting ${id} in ${projectName}.`;
export const resumingThought = (id: string, projectName: string): string => `Resuming ${id} in ${projectName}.`;
export const alreadyRunningThought = (id: string, projectName: string): string => `${id} is already running in ${projectName}.`;
export const agentBlockedError = (id: string): string =>
  `Overdeck did not start ${id}: its agent cannot be started or resumed from Linear. Open the Overdeck dashboard on this machine.`;
export const projectQuestion = (teamKey: string, id: string): string =>
  `Team ${teamKey} has no Overdeck project yet. Pick the project to run ${id} in. Overdeck remembers this choice for team ${teamKey}. You can also reply with a project key.`;
export const NO_ISSUE_ERROR = 'Overdeck can only run a session that belongs to an issue.';
export const UNPARSEABLE_ERROR =
  'Overdeck cannot run this issue because its team key is not made only of letters. Overdeck issue ids look like ENG-42.';
export const mentionResponse = (id: string): string => `Overdeck runs issues that are delegated to it. Delegate ${id} to Overdeck to start it.`;
export const noEligibleProjectError = (id: string): string =>
  `No Overdeck project on this machine can take Linear issues, so ${id} did not start. Register a project that tracks issues in Linear, then delegate the issue again.`;
export const trackerMismatchError = (teamKey: string, projectName: string, tracker: string, id: string): string =>
  `Team ${teamKey} belongs to the Overdeck project ${projectName}, which tracks its issues in ${tracker}, so Overdeck did not start ${id}.`;
export const startFailedError = (id: string): string =>
  `Overdeck could not start ${id}. Open the Overdeck dashboard on this machine for details, then delegate the issue again.`;
export const stoppedResponse = (id: string): string => `Stopped ${id}. The workspace and branch are kept.`;
export const NOTHING_TO_STOP_RESPONSE = 'Nothing is running for this session, so nothing was stopped.';
export const CANCELLED_RESPONSE = 'Cancelled. Nothing was started.';
export const stopFailedError = (id: string): string => `Overdeck could not stop ${id}. Stop it from the Overdeck dashboard.`;
export const NOT_RECOGNIZED_BODY = 'That reply did not name a project Overdeck can use. Pick one of the options, or reply with a project key.';
export const REPLY_UNHANDLED_RESPONSE =
  'Overdeck got your reply, but it cannot pass replies to a running agent yet. Use the Overdeck dashboard to talk to the agent.';

export interface LaunchedCommand {
  readonly completion: Promise<void>;
}

export interface ResolvedLinearProject {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectPath: string;
}

export type WorkAgentAction = 'start' | 'resume' | 'running' | 'blocked';

export interface LinearStartDeps {
  readonly sessions: Pick<LinearSessionStore, 'get' | 'upsert' | 'startInRun' | 'runOf' | 'stopRun'>;
  /** D-19; the default maps `getWorkAgentLifecycleState`. */
  workAgentAction(issueId: string): Promise<WorkAgentAction>;
  api(tokens: IntegrationTokens): LinearAgentApi;
  delegationEnabled(): Promise<boolean>;
  listProjects(): Promise<readonly ProjectEntry[]>;
  resolveProject(identifier: string): ResolvedLinearProject | null;
  trackerOf(identifier: string): string;
  bindPrefix(projectKey: string, prefix: string): Promise<BindResult>;
  launch(args: readonly string[], input: { readonly issueId: string; readonly cwd: string }): Promise<LaunchedCommand>;
  now(): number;
  log?(line: string): void;
  /** Receives each completion follower, so a caller (or a test) can wait for it. */
  follow?(work: Promise<void>): void;
  /** The starts and resumes this handler launched that have not exited yet (a stop waits for them). */
  readonly inflight?: LinearInflightStarts;
}

interface InflightStart {
  /** Settles, never rejects, when the start or resume command exits. */
  readonly settled: Promise<void>;
  /** Set when a stop from Linear waits for this command; the stop then sends the one result. */
  stopping: boolean;
}

/**
 * The `pan start` / `pan resume` commands this handler launched, per issue, until they exit.
 *
 * `pan kill` run while `pan start` is still setting up finds no agent, prints "nothing to do" and
 * exits 0, and the start then brings the agent up. So a stop waits for the issue's in-flight start
 * to exit before it launches `pan kill` (amended WI-8 step 3 and D-3). The map is in memory only:
 * after a dashboard restart a start that is still running is not known here, and a stop runs the
 * kill at once.
 */
export class LinearInflightStarts {
  private readonly byIssue = new Map<string, InflightStart>();

  track(issueId: string, completion: Promise<void>): InflightStart {
    const entry: InflightStart = {
      settled: completion.then(
        () => undefined,
        () => undefined,
      ),
      stopping: false,
    };
    this.byIssue.set(issueId, entry);
    void entry.settled.then(() => {
      if (this.byIssue.get(issueId) === entry) this.byIssue.delete(issueId);
    });
    return entry;
  }

  /** Marks the issue's in-flight start as stopping and returns its settlement; null when none is running. */
  claimForStop(issueId: string): Promise<void> | null {
    const entry = this.byIssue.get(issueId);
    if (entry === undefined) return null;
    entry.stopping = true;
    return entry.settled;
  }
}

type RunCommand = Extract<DelegationEffect, { kind: 'run' }>['command'];
type PostResult = 'posted' | 'transient' | 'permanent';

/** D-4: a Linear or directory failure that a later redelivery may not meet. */
export function isTransient(error: unknown): boolean {
  if (error instanceof LinearApiError) return error.code === 'unavailable';
  if (error instanceof IntegrationRequestError) return error.code === 'offline' || error.code === 'timeout' || error.code === 'upstream_unavailable';
  return false;
}

function sessionIdOf(command: DelegationCommand): string | null {
  if (command.sessionId) return command.sessionId;
  return command.replyTo.kind === 'linear-agent-session' ? command.replyTo.sessionId : null;
}

/** Everything one command's handling shares. */
class LinearCommandRun {
  constructor(
    readonly command: RunCommand,
    readonly sessionId: string,
    readonly api: LinearAgentApi,
    readonly deps: LinearStartDeps,
  ) {}

  log(outcome: string): void {
    const line = `[linear-agent] ${this.command.event.deliveryId} ${outcome}`;
    if (this.deps.log) this.deps.log(line);
    else console.info(line);
  }

  done(outcome: string): IntegrationHandlerOutcome {
    this.log(outcome);
    return { kind: 'done' };
  }

  failed(reason: string): IntegrationHandlerOutcome {
    this.log(reason);
    return { kind: 'failed', reason };
  }

  retry(): IntegrationHandlerOutcome {
    this.log('retry');
    return { kind: 'retry', retryAfterSeconds: LINEAR_RETRY_AFTER_SECONDS };
  }

  async post(activity: LinearActivity): Promise<PostResult> {
    try {
      await this.api.postActivity(this.command.installationId, this.sessionId, activity);
      return 'posted';
    } catch (error) {
      return isTransient(error) ? 'transient' : 'permanent';
    }
  }

  /** A post whose failure changes nothing: logged by kind, then ignored. */
  async postBestEffort(activity: LinearActivity): Promise<void> {
    const result = await this.post(activity);
    if (result !== 'posted') this.log(`post_${result}`);
  }

  async record(fields: { readonly issueId: string; readonly teamKey: string; readonly projectKey: string | null; readonly state: LinearSessionState }): Promise<void> {
    const now = this.deps.now();
    const existing = await this.deps.sessions.get(this.sessionId);
    const record: LinearSessionRecord = {
      sessionId: this.sessionId,
      installationId: this.command.installationId,
      issueId: fields.issueId,
      teamKey: fields.teamKey,
      projectKey: fields.projectKey,
      runId: existing?.runId ?? null,
      state: fields.state,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      startedAt: existing?.startedAt ?? null,
    };
    await this.deps.sessions.upsert(record);
  }
}

/** The target contract the campaign map named: one command in, one handler outcome out. */
export async function delegateLinear(
  effect: Extract<DelegationEffect, { kind: 'run' }>,
  context: IntegrationHandlerContext,
  deps: LinearStartDeps,
): Promise<IntegrationHandlerOutcome> {
  const command = effect.command;
  const sessionId = sessionIdOf(command);
  if (context.tokens === null || sessionId === null) {
    const reason = context.tokens === null ? 'no_token_client' : 'no_session';
    (deps.log ?? console.info)(`[linear-agent] ${command.event.deliveryId} ${reason}`);
    return { kind: 'failed', reason };
  }
  const run = new LinearCommandRun(command, sessionId, deps.api(context.tokens), deps);
  switch (command.action) {
    case 'start':
      return handleStart(run);
    case 'steer':
      return handleSteer(run, command.text);
    case 'stop':
      return handleStop(run);
    default:
      return run.failed('unsupported_action');
  }
}

async function handleStart(run: LinearCommandRun): Promise<IntegrationHandlerOutcome> {
  const subject = run.command.subject;
  if (subject === null) {
    await run.postBestEffort({ type: 'error', body: NO_ISSUE_ERROR });
    return run.failed('no_issue');
  }
  const parsed = parseIssueId(subject.ref);
  if (parsed === null || parsed.format !== 'standard') {
    await run.postBestEffort({ type: 'error', body: UNPARSEABLE_ERROR });
    return run.failed('unparseable_identifier');
  }
  const id = parsed.raw.toUpperCase();
  const teamKey = parsed.prefix;

  let delegation: Awaited<ReturnType<LinearAgentApi['issueDelegation']>>;
  try {
    delegation = await run.api.issueDelegation(run.command.installationId, id);
  } catch (error) {
    return isTransient(error) ? run.retry() : run.failed('linear_refused');
  }
  if (delegation === null || !delegation.delegatedToApp) {
    await run.record({ issueId: id, teamKey, projectKey: null, state: 'refused' });
    await run.postBestEffort({ type: 'response', body: mentionResponse(id) });
    return run.failed('not_delegated');
  }

  const project = run.deps.resolveProject(id);
  if (project !== null) return startMapped(run, id, teamKey, project, 'started');

  const eligible = eligibleProjects(await run.deps.listProjects());
  if (eligible.length === 0) {
    await run.record({ issueId: id, teamKey, projectKey: null, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: noEligibleProjectError(id) });
    return run.failed('no_eligible_project');
  }
  const candidates = repositoryCandidates(eligible);
  let suggestions: Awaited<ReturnType<LinearAgentApi['suggestRepositories']>> = [];
  if (candidates.length > 0) {
    try {
      suggestions = await run.api.suggestRepositories(run.command.installationId, {
        issueUuid: delegation.issueUuid,
        sessionId: run.sessionId,
        candidates,
      });
    } catch {
      run.log('suggestions_unavailable');
    }
  }
  await run.record({ issueId: id, teamKey, projectKey: null, state: 'awaiting-project' });
  const posted = await run.post({ type: 'elicitation', body: projectQuestion(teamKey, id), options: projectOptions(rankProjects(eligible, suggestions)) });
  if (posted === 'transient') return run.retry();
  if (posted === 'permanent') return run.failed('linear_refused');
  return run.done('awaiting_project');
}

/** WI-7: the answer to the project question, or a reply this issue does not handle yet (D-14). */
async function handleSteer(run: LinearCommandRun, text: string): Promise<IntegrationHandlerOutcome> {
  const record = await run.deps.sessions.get(run.sessionId);
  if (record === null || record.state !== 'awaiting-project') {
    await run.postBestEffort({ type: 'response', body: REPLY_UNHANDLED_RESPONSE });
    return run.done('reply_unhandled');
  }
  const eligible = eligibleProjects(await run.deps.listProjects());
  const match = matchProjectAnswer(text, eligible);
  if (match === null) return askAgain(run, eligible);
  let bound: BindResult;
  try {
    bound = await run.deps.bindPrefix(match.key, record.teamKey);
  } catch {
    // The locked writer changes projects.yaml in one rename, so nothing happened yet.
    return run.retry();
  }
  // `claimed`: some project took the prefix meanwhile; the issue starts wherever it now resolves.
  if (!bound.ok && bound.reason !== 'claimed') return askAgain(run, eligible);
  const project = run.deps.resolveProject(record.issueId);
  if (project === null) return askAgain(run, eligible);
  return startMapped(run, record.issueId, record.teamKey, project, 'choice_started');
}

/** WI-8: stop the session's run, if it is the issue's active run (D-8). */
async function handleStop(run: LinearCommandRun): Promise<IntegrationHandlerOutcome> {
  const record = await run.deps.sessions.get(run.sessionId);
  if (record?.state === 'awaiting-project') {
    await run.record({ issueId: record.issueId, teamKey: record.teamKey, projectKey: record.projectKey, state: 'stopped' });
    await run.postBestEffort({ type: 'response', body: CANCELLED_RESPONSE });
    return run.done('stop_cancelled');
  }
  const issueRun = record === null ? null : await run.deps.sessions.runOf(record.issueId);
  if (record === null || record.state !== 'started' || record.runId === null || issueRun?.state !== 'active' || issueRun.runId !== record.runId) {
    await run.postBestEffort({ type: 'response', body: NOTHING_TO_STOP_RESPONSE });
    return run.done('stop_nothing');
  }
  const id = record.issueId;
  // Captured now: the follower stops this run, never one opened while the kill ran.
  const runId = record.runId;
  const cwd = run.deps.resolveProject(id)?.projectPath ?? process.cwd();
  const startExited = run.deps.inflight?.claimForStop(id) ?? null;
  if (startExited !== null) {
    // D-3 (amended): `handle` still never waits. The follower waits for the in-flight start to
    // exit, then kills, so the agent it brings up is the one the kill stops.
    follow(
      run,
      startExited.then(async () => {
        let launched: LaunchedCommand;
        try {
          launched = await run.deps.launch(['kill', id], { issueId: id, cwd });
        } catch {
          await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
          run.log('launch_failed');
          return;
        }
        await followKill(run, id, runId, launched);
      }),
    );
    return run.done('stop_waiting');
  }
  let launched: LaunchedCommand;
  try {
    launched = await run.deps.launch(['kill', id], { issueId: id, cwd });
  } catch {
    await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
    return run.failed('launch_failed');
  }
  follow(run, followKill(run, id, runId, launched));
  return run.done('stop_launched');
}

/** D-3: a kill that exits 0 stops the run and confirms; a non-zero exit leaves the run active. */
function followKill(run: LinearCommandRun, id: string, runId: string, launched: LaunchedCommand): Promise<void> {
  return launched.completion.then(
    async () => {
      await run.deps.sessions.stopRun(id, runId, run.deps.now());
      await run.postBestEffort({ type: 'response', body: stoppedResponse(id) });
    },
    async () => {
      await run.postBestEffort({ type: 'error', body: stopFailedError(id) });
      run.log('launch_failed');
    },
  );
}

/** Re-posts the project question with the not-recognized body; options in key order (no new suggestion query). */
async function askAgain(run: LinearCommandRun, eligible: readonly ProjectEntry[]): Promise<IntegrationHandlerOutcome> {
  const posted = await run.post({ type: 'elicitation', body: NOT_RECOGNIZED_BODY, options: projectOptions(rankProjects(eligible, [])) });
  if (posted === 'transient') return run.retry();
  if (posted === 'permanent') return run.failed('linear_refused');
  return run.done('choice_unrecognized');
}

/** WI-6 steps 6-7: the tracker check, then start, resume or attach (D-11, D-19, D-8). */
async function startMapped(
  run: LinearCommandRun,
  id: string,
  teamKey: string,
  project: ResolvedLinearProject,
  startedOutcome: string,
): Promise<IntegrationHandlerOutcome> {
  const tracker = run.deps.trackerOf(id);
  if (tracker !== 'linear') {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: trackerMismatchError(teamKey, project.projectName, tracker, id) });
    return run.failed('tracker_mismatch');
  }
  const action = await run.deps.workAgentAction(id);
  if (action === 'blocked') {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'refused' });
    await run.postBestEffort({ type: 'error', body: agentBlockedError(id) });
    return run.failed('agent_blocked');
  }
  const now = run.deps.now();
  const existing = await run.deps.sessions.get(run.sessionId);
  await run.deps.sessions.startInRun(
    {
      sessionId: run.sessionId,
      installationId: run.command.installationId,
      issueId: id,
      teamKey,
      projectKey: project.projectKey,
      createdAt: existing?.createdAt ?? now,
    },
    now,
  );
  if (action === 'running') {
    await run.postBestEffort({ type: 'thought', body: alreadyRunningThought(id, project.projectName) });
    return run.done('attached');
  }
  const resume = action === 'resume';
  await run.postBestEffort({ type: 'thought', body: resume ? resumingThought(id, project.projectName) : startingThought(id, project.projectName) });
  let launched: LaunchedCommand;
  try {
    launched = await run.deps.launch(resume ? ['resume', id] : ['start', id, '--plan', 'auto'], { issueId: id, cwd: project.projectPath });
  } catch {
    await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'failed' });
    await run.postBestEffort({ type: 'error', body: startFailedError(id) });
    return run.failed('launch_failed');
  }
  const inflight = run.deps.inflight?.track(id, launched.completion);
  follow(
    run,
    launched.completion.then(
      () => undefined,
      async () => {
        // A stop from Linear that waits for this start sends the session's one final result (FR-2).
        if (inflight?.stopping) return;
        // A stop can also end the start command; it already sent the result, so a failed start
        // reports only while this run is still active.
        const current = await run.deps.sessions.get(run.sessionId);
        const issueRun = await run.deps.sessions.runOf(id);
        if (current?.state !== 'started' || current.runId === null || issueRun?.state !== 'active' || issueRun.runId !== current.runId) return;
        await run.record({ issueId: id, teamKey, projectKey: project.projectKey, state: 'failed' });
        await run.postBestEffort({ type: 'error', body: startFailedError(id) });
        run.log('launch_failed');
      },
    ),
  );
  return run.done(resume ? 'resumed' : startedOutcome);
}

/** D-3: a follower never throws into the intake; its failure is logged by kind only. */
function follow(run: LinearCommandRun, work: Promise<void>): void {
  const guarded = work.catch(() => run.log('follower_failed'));
  run.deps.follow?.(guarded);
}

async function defaultWorkAgentAction(issueId: string): Promise<WorkAgentAction> {
  const state = await getWorkAgentLifecycleState(issueId);
  if (state.isRunning) return 'running';
  // A live planner (auto-planning after a delegation) counts as running: a second `pan start` would
  // close its pane and start planning over (amended D-19).
  if ((await isAlive(`planning-${issueId.toLowerCase()}`)).alive) return 'running';
  if (state.recommendedAction === 'resume') return 'resume';
  if (state.recommendedAction === 'none') return 'blocked';
  return 'start';
}

function defaultDeps(sessions: LinearStartDeps['sessions']): LinearStartDeps {
  return {
    sessions,
    workAgentAction: defaultWorkAgentAction,
    api: (tokens) => createLinearAgentApi({ tokens }),
    delegationEnabled: async () => (await loadConfigNoMigration()).config.integrations.linear.delegation,
    listProjects: listProjectsAsync,
    resolveProject: (identifier) => {
      const resolved = resolveProjectFromIssueSync(identifier);
      return resolved === null ? null : { projectKey: resolved.projectKey, projectName: resolved.projectName, projectPath: resolved.projectPath };
    },
    trackerOf: resolveTrackerType,
    bindPrefix: bindIssuePrefix,
    launch: async (args, input) =>
      launchPanCommandDetached({
        agentSessionName: `agent-${input.issueId.toLowerCase()}`,
        issueId: input.issueId,
        role: 'work',
        workspacePath: input.cwd,
        cwd: input.cwd,
        args: [...args],
      }),
    now: () => Date.now(),
  };
}

export type LinearHandler = IntegrationHandler & {
  /** Resolves once every completion follower started so far has settled. */
  idle(): Promise<void>;
};

export function createLinearHandler(overrides: Partial<LinearStartDeps> & Pick<LinearStartDeps, 'sessions'>): LinearHandler {
  const pending = new Set<Promise<void>>();
  const deps: LinearStartDeps = {
    ...defaultDeps(overrides.sessions),
    inflight: new LinearInflightStarts(),
    ...overrides,
    follow: (work) => {
      pending.add(work);
      void work.finally(() => pending.delete(work));
      overrides.follow?.(work);
    },
  };
  return {
    provider: 'linear',
    async install(_view: IntegrationInstallView): Promise<IntegrationInstallOptions> {
      if (!(await deps.delegationEnabled())) return { capabilities: {}, project: null };
      return { capabilities: { start: true, stop: true, steer: true }, project: null };
    },
    handle: (effect, context) => delegateLinear(effect, context, deps),
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
