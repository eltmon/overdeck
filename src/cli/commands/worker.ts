/**
 * `pan worker run | wait | report | list | register | a2a` (PAN-3920 W14, W19, FR-10, FR-11, FR-16, D17).
 *
 * `run` starts a registered worker (a native agent with role `worker`) for an
 * issue and blocks until it reports, dies, idles out, or hits the deadline.
 * The report body goes to stdout; every status line goes to stderr. Exit codes:
 *
 *   0  report with status `done`
 *   4  report with status `blocked` or `failed` (body still printed)
 *   2  the worker exited, or sat idle, without a report
 *   3  timeout (the worker is still running)
 *   1  usage or spawn error
 *
 * With `--capability`, `--target` or `--task-type` (PAN-8208) the dashboard chooses who gets the brief, a worker here or an
 * external agent, and starts it. `--a2a` names an external agent. Both go through `POST /api/workers`.
 *
 * `register` records an agent another tool launched (an external agent) in
 * the Agents Directory; Overdeck can show and read it, never tell or stop it.
 */
import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { Command } from 'commander';
import { Effect } from 'effect';
import { EFFORT_LEVELS, isEffortLevel, type WorkerReservation } from '@overdeck/contracts';

import { exitCli } from '../exit.js';
import { readApprovalWaits } from '../approval-waits.js';
import { resolveIssueId } from '../../lib/issue-id.js';
import { openReservationOf } from '../../lib/cloister/budget-reservations.js';
import { formatDisplayCost } from '../../lib/currency/display.js';
import type { RuntimeName } from '../../lib/runtimes/types.js';
import { isAlive as livenessIsAlive, isConfirmedDead, type LivenessVerdict } from '../../lib/agents/liveness.js';
import {
  PARENT_ID_RE,
  WORKER_ID_RE,
  isChromeHelper,
  isWorkerReportStatus,
  listWorkers,
  startWorker,
  waitForWorkerReport,
  workerDir,
  writeWorkerReport,
  type StartWorkerOptions,
  type StartedWorker,
  type WaitOptions,
  type WaitOutcome,
  type WorkerListing,
  type WaitingWorker,
  type WorkerReportStatus,
} from '../../lib/agents/worker/index.js';
import { stillQueued } from '../../lib/agents/worker/queued.js';
import { ticketText } from '../../lib/fleet/queue-admit.js';
import { callDashboard, errorText } from './dashboard-call.js';
import { registerA2aCommands } from './worker-a2a.js';
import {
  defaultRemoteWorkerCliDeps,
  parseNeedsFlag,
  resolveMachineFlag,
  type RemoteWorkerCliDeps,
  startRemoteWorker,
  stopRemoteWorker,
  waitForAnyWorker,
} from './worker-remote.js';
import {
  parseExternalRegisterFields,
  performExternalRegistration,
  type ExternalRegisterRequest,
} from '../../lib/agents/external-register.js';

export const WORKER_EXIT = { done: 0, usage: 1, noReport: 2, timeout: 3, blocked: 4 } as const;

const DASHBOARD_STOP_TIMEOUT_MS = 30_000;
/** A worker here can need a new worktree first. */
const DASHBOARD_START_TIMEOUT_MS = 300_000;

const HARNESSES: readonly RuntimeName[] = ['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity'];

export interface WorkerCliDeps {
  startWorker: (options: StartWorkerOptions) => Promise<StartedWorker | WaitingWorker>;
  waitForWorkerReport: (id: string, options: WaitOptions) => Promise<WaitOutcome>;
  writeWorkerReport: (id: string, report: { body: string; status?: WorkerReportStatus }) => Promise<number>;
  listWorkers: (filter: { issueId?: string; parentId?: string; workId?: string }) => Promise<WorkerListing[]>;
  isAlive: (id: string) => Promise<LivenessVerdict>;
  stopWorker: (id: string) => Promise<void>;
  workerExists: (id: string) => Promise<boolean>;
  isChromeHelper: (id: string) => boolean;
  /** Asks the dashboard to stop the worker, so that a worker's own command does not end half-way. */
  stopThroughDashboard: (id: string) => Promise<void>;
  /** PAN-8205, PAN-8208: the dashboard sends the brief to an external agent or starts a worker here (then without `a2a`), or asks the owner of a vendor (then with `vendor`, PAN-8213); throws its refusal. */
  startAtDashboard: (body: Record<string, unknown>) => Promise<{ id: string; message: string; a2a?: string; vendor?: string; target?: { name: string }; reason?: string }>;
  registerExternal: (request: ExternalRegisterRequest) => Promise<{ id: string; created: boolean }>;
  cwd: () => string;
  readFile: (path: string) => Promise<string>;
  readStdin: () => Promise<string>;
  stdinIsTTY: () => boolean;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** PAN-7057: who waits for approval; absent ⇒ nobody is marked. */
  approvalWaits?: () => Promise<ReadonlyMap<string, string>>;
  /** PAN-7866: a worker's open budget reservation; absent ⇒ none is shown. */
  reservationOf?: (id: string) => WorkerReservation | null;
  /** PAN-4651: the fleet calls behind `--machine`; absent ⇒ the defaults. */
  remote?: RemoteWorkerCliDeps;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

export function defaultWorkerCliDeps(): WorkerCliDeps {
  return {
    startWorker: (options) => startWorker(options),
    // PAN-4651 D-4651-6: a stand-in waits on its remote.json; a local worker on the liveness oracle.
    waitForWorkerReport: (id, options) => waitForAnyWorker(id, options, waitForWorkerReport),
    writeWorkerReport: (id, report) => writeWorkerReport(id, report),
    listWorkers: (filter) => listWorkers(filter),
    isAlive: (id) => livenessIsAlive(id),
    stopWorker: async (id) => {
      const { stopAgent } = await import('../../lib/agents/termination.js');
      await Effect.runPromise(stopAgent(id, 'operator'));
    },
    workerExists: (id) => access(workerDir(id)).then(() => true, () => false),
    isChromeHelper,
    stopThroughDashboard: async (id) => {
      const response = await callDashboard(`/api/workers/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {}, signal: AbortSignal.timeout(DASHBOARD_STOP_TIMEOUT_MS) });
      if (!response.ok) throw new Error(await errorText(response));
    },
    startAtDashboard: async (body) => {
      const response = await callDashboard('/api/workers', { method: 'POST', body, signal: AbortSignal.timeout(DASHBOARD_START_TIMEOUT_MS) });
      if (!response.ok) throw new Error(await errorText(response));
      return await response.json() as Awaited<ReturnType<WorkerCliDeps['startAtDashboard']>>;
    },
    registerExternal: (request) => performExternalRegistration(request),
    cwd: () => process.cwd(),
    readFile: (path) => readFile(path, 'utf8'),
    readStdin: readAllStdin,
    stdinIsTTY: () => Boolean(process.stdin.isTTY),
    env: process.env,
    approvalWaits: () => readApprovalWaits(),
    reservationOf: openReservationOf,
    stdout: (text) => { process.stdout.write(text.endsWith('\n') ? text : `${text}\n`); },
    stderr: (text) => { process.stderr.write(text.endsWith('\n') ? text : `${text}\n`); },
  };
}

function parseSeconds(raw: string | undefined, flag: string, deps: WorkerCliDeps): number | null | 'invalid' {
  if (raw === undefined) return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    deps.stderr(`${flag} must be a positive number of seconds; got ${raw}.`);
    return 'invalid';
  }
  return seconds * 1000;
}

/**
 * Parent resolution (Q3): `--parent`, then `OVERDECK_AGENT_ID`, then
 * `OVERDECK_CONVERSATION`. With none, an agent (non-TTY stdin) is refused;
 * an interactive operator shell may run a parentless worker.
 */
export function resolveWorkerParent(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const candidate = explicit ?? env.OVERDECK_AGENT_ID ?? env.OVERDECK_CONVERSATION;
  return candidate?.trim() ? candidate.trim() : null;
}

export const MISSING_PARENT_MESSAGE =
  'Cannot tell which conversation or agent is spawning this worker. Pass --parent <conversation-or-agent-id>.';

/** What a waiting parent reads about the budget; empty without a reservation. */
function reservationText(reservation: WorkerReservation | null): string {
  if (!reservation) return '';
  const { reservedUsd, recordedUsd, checkpointRequestedAt } = reservation;
  return `${formatDisplayCost(reservedUsd)} reserved, ${formatDisplayCost(recordedUsd)} recorded; `
    + (checkpointRequestedAt === null ? '' : `checkpoint requested ${checkpointRequestedAt}; `);
}

/**
 * Print a wait outcome per D17 and return the exit code. The status line names
 * the report's seq and the exact next wait (`--after <seq>`), so a caller that
 * loops never reads the same report twice and never skips one.
 */
export function reportOutcome(
  id: string,
  outcome: WaitOutcome,
  deps: Pick<WorkerCliDeps, 'stdout' | 'stderr' | 'reservationOf'>,
  afterSeq?: number,
): number {
  switch (outcome.kind) {
    case 'report': {
      deps.stdout(outcome.report.body);
      deps.stderr(
        `worker ${id} report ${outcome.report.seq}: ${outcome.report.status}; `
        + `next: pan worker wait ${id} --after ${outcome.report.seq}`,
      );
      return outcome.report.status === 'done' ? WORKER_EXIT.done : WORKER_EXIT.blocked;
    }
    case 'exited-without-report':
    case 'idle-without-report': {
      if (outcome.lastAssistantMessage !== null) {
        deps.stdout(`[no report — last assistant message]\n${outcome.lastAssistantMessage}`);
      } else {
        deps.stdout(`[no report — transcript: ${outcome.transcriptPath ?? 'not found'}]`);
      }
      deps.stderr(outcome.kind === 'exited-without-report'
        ? `worker ${id} exited without a report`
        : `worker ${id} is idle without a report and is still running; follow up with pan tell ${id} "<message>", then pan worker wait ${id}`);
      return WORKER_EXIT.noReport;
    }
    case 'timeout':
      deps.stderr(`worker ${id} is still running; ${reservationText(deps.reservationOf?.(id) ?? null)}run: pan worker wait ${id}${afterSeq !== undefined ? ` --after ${afterSeq}` : ''}`);
      return WORKER_EXIT.timeout;
  }
}

export interface WorkerRunOptions {
  issue?: string;
  prompt?: string;
  brief?: string;
  model?: string;
  harness?: string;
  readOnly?: boolean;
  cwd?: string;
  /** PAN-8191: one repository of the workspace. */
  repo?: string;
  parent?: string;
  name?: string;
  detach?: boolean;
  timeout?: string;
  stopAfterReport?: boolean;
  effort?: string;
  /** PAN-4651: a linked machine's label or environment id, or `auto`. */
  machine?: string;
  needs?: string;
  pushFirst?: boolean;
  ignoreUnpushed?: boolean;
  /** PAN-7838: a helper in the operator's own Chrome. */
  chrome?: boolean;
  /** PAN-8205: a registered external agent. */
  a2a?: string;
  freshContext?: boolean;
  /** PAN-8208: comma-separated tags that the target must have, all of them. */
  capability?: string;
  /** PAN-8208: the id of the target, as `pan agents list` shows it. */
  target?: string;
  taskType?: string;
  /** PAN-8213: with `--capability write:<vendor>`, the account there. */
  account?: string;
}

/** What a choice by capability cannot be combined with: another way to choose where the work runs. */
const NOT_MATCHED = [
  ['machine', '--machine'], ['needs', '--needs'], ['cwd', '--cwd'], ['chrome', '--chrome'], ['pushFirst', '--push-first'], ['ignoreUnpushed', '--ignore-unpushed'],
] as const;

/** What `--a2a` cannot be combined with. */
const LOCAL_ONLY = [
  ['model', '--model'], ['harness', '--harness'], ['effort', '--effort'], ['readOnly', '--read-only'], ['cwd', '--cwd'], ['repo', '--repo'], ['chrome', '--chrome'],
  ['machine', '--machine'], ['needs', '--needs'], ['pushFirst', '--push-first'], ['ignoreUnpushed', '--ignore-unpushed'],
] as const;

export async function workerRunCommand(options: WorkerRunOptions, deps: WorkerCliDeps): Promise<number> {
  if (!options.issue) {
    deps.stderr('--issue is required: a worker belongs to an issue.');
    return WORKER_EXIT.usage;
  }
  if (Boolean(options.prompt) === Boolean(options.brief)) {
    deps.stderr('Pass exactly one of --prompt <text> or --brief <file>.');
    return WORKER_EXIT.usage;
  }
  if (options.harness && !HARNESSES.includes(options.harness as RuntimeName)) {
    deps.stderr(`Unknown --harness ${options.harness}; expected one of ${HARNESSES.join(', ')}.`);
    return WORKER_EXIT.usage;
  }
  if (options.effort && !isEffortLevel(options.effort)) {
    deps.stderr(`Unknown --effort ${options.effort}; expected one of ${EFFORT_LEVELS.join(', ')}.`);
    return WORKER_EXIT.usage;
  }
  if (options.chrome && (options.machine || options.needs || options.cwd)) {
    deps.stderr("--chrome cannot be combined with --machine, --needs or --cwd: the helper uses the operator's Chrome on this machine.");
    return WORKER_EXIT.usage;
  }
  if (options.repo && (options.cwd || options.machine || options.needs || options.chrome)) {
    deps.stderr('--repo cannot be combined with --cwd, --machine, --needs or --chrome.');
    return WORKER_EXIT.usage;
  }
  const matched = options.capability !== undefined || options.target !== undefined || options.taskType !== undefined;
  if (options.freshContext && !options.a2a && !matched) {
    deps.stderr('--fresh-context goes with --a2a.');
    return WORKER_EXIT.usage;
  }
  if (options.account !== undefined && !options.capability?.includes('write:')) {
    deps.stderr('--account goes with --capability write:<vendor>.');
    return WORKER_EXIT.usage;
  }
  const placed = matched ? NOT_MATCHED.filter(([field]) => options[field] !== undefined).map(([, flag]) => flag) : [];
  if (placed.length > 0) {
    deps.stderr(`--capability, --target and --task-type cannot be combined with ${placed.join(', ')}.`);
    return WORKER_EXIT.usage;
  }
  const local = options.a2a ? LOCAL_ONLY.filter(([field]) => options[field] !== undefined).map(([, flag]) => flag) : [];
  if (local.length > 0) {
    deps.stderr(`--a2a cannot be combined with ${local.join(', ')}: the external agent chooses how it works.`);
    return WORKER_EXIT.usage;
  }
  const timeoutMs = parseSeconds(options.timeout, '--timeout', deps);
  if (timeoutMs === 'invalid') return WORKER_EXIT.usage;

  const parentId = resolveWorkerParent(options.parent, deps.env);
  if (!parentId && !deps.stdinIsTTY()) {
    deps.stderr(MISSING_PARENT_MESSAGE);
    return WORKER_EXIT.usage;
  }
  if (parentId && !PARENT_ID_RE.test(parentId)) {
    deps.stderr(`Invalid parent id ${JSON.stringify(parentId)}.`);
    return WORKER_EXIT.usage;
  }

  let prompt = options.prompt ?? '';
  if (options.brief) {
    try {
      prompt = await deps.readFile(options.brief);
    } catch (error) {
      deps.stderr(`Cannot read --brief ${options.brief}: ${error instanceof Error ? error.message : String(error)}`);
      return WORKER_EXIT.usage;
    }
  }

  if (options.a2a || matched) {
    let id: string;
    let local = false;
    try {
      const { model, harness, effort, readOnly, repo, target, taskType, account } = options;
      const sent = await deps.startAtDashboard({
        a2a: options.a2a, issueId: resolveIssueId(options.issue), prompt, parentId, freshContext: options.freshContext === true, ...(options.name ? { name: options.name } : {}),
        ...(matched ? { capabilities: options.capability?.split(',').map((tag) => tag.trim()).filter(Boolean), target, taskType, account, model, harness, effort, readOnly, repo } : {}),
      });
      id = sent.id;
      local = sent.a2a === undefined && sent.vendor === undefined;
      deps.stderr(`worker ${id}: ${sent.message}${sent.target ? `. ${sent.target.name} got it: ${sent.reason}` : ''}`);
    } catch (error) {
      deps.stderr(`Not sent: ${error instanceof Error ? error.message : String(error)}`);
      return WORKER_EXIT.usage;
    }
    if (options.detach) {
      deps.stdout(id);
      return WORKER_EXIT.done;
    }
    const outcome = await deps.waitForWorkerReport(id, { afterSeq: 0, timeoutMs });
    const code = reportOutcome(id, outcome, deps);
    if (local && options.stopAfterReport && outcome.kind === 'report') await stopAfterReport(id, deps);
    return code;
  }

  if (options.machine) {
    const code = await runOnMachine(options, { issueId: resolveIssueId(options.issue), prompt, parentId, timeoutMs }, deps);
    if (code !== null) return code;
  }

  let started: StartedWorker | WaitingWorker;
  try {
    started = await deps.startWorker({
      issueId: resolveIssueId(options.issue),
      prompt,
      parentId,
      model: options.model,
      harness: options.harness as RuntimeName | undefined,
      readOnly: options.readOnly === true,
      cwd: options.cwd,
      ...(options.repo ? { repo: options.repo } : {}),
      name: options.name,
      effort: options.effort,
      ...(options.chrome ? { chrome: true } : {}),
    });
  } catch (error) {
    const workerId = (error as { workerId?: string }).workerId;
    deps.stderr(`Could not start the worker: ${error instanceof Error ? error.message : String(error)}`);
    if (workerId && await deps.workerExists(workerId)) {
      deps.stderr(`Its pane may exist: stop it with pan kill ${workerId}`);
    }
    return WORKER_EXIT.usage;
  }

  const queue = 'queue' in started ? started.queue : null;
  // The dashboard starts it when its turn comes, also when this command has ended.
  if (queue) deps.stderr(`worker ${started.id} ${ticketText(queue)}. To cancel it: pan kill ${started.id}`);
  if (options.detach) {
    deps.stdout(started.id);
    return WORKER_EXIT.done;
  }

  if (!queue) deps.stderr(`worker ${started.id} started (cwd ${started.cwd})`);
  const outcome = await deps.waitForWorkerReport(started.id, { afterSeq: 0, timeoutMs });
  const code = reportOutcome(started.id, outcome, deps);
  if (options.stopAfterReport && outcome.kind === 'report') await stopAfterReport(started.id, deps);
  return code;
}

async function stopAfterReport(id: string, deps: WorkerCliDeps): Promise<void> {
  await deps.stopWorker(id).catch((error: unknown) => {
    deps.stderr(`Could not stop ${id}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/**
 * `--machine` (PAN-4651 FR-2): null when the target is this machine (the local
 * path continues), else the exit code of the remote run and its wait.
 */
async function runOnMachine(
  options: WorkerRunOptions,
  input: { issueId: string; prompt: string; parentId: string | null; timeoutMs: number | null },
  deps: WorkerCliDeps,
): Promise<number | null> {
  const remote = deps.remote ?? defaultRemoteWorkerCliDeps();
  const needs = parseNeedsFlag(options.needs);
  let target;
  try {
    target = await resolveMachineFlag(options.machine!, needs, await remote.issueOrigin(input.issueId), remote);
  } catch (error) {
    deps.stderr(`Could not reach the dashboard to place the worker: ${(error as Error).message}`);
    return WORKER_EXIT.usage;
  }
  if (target.kind === 'error') {
    deps.stderr(target.message);
    return WORKER_EXIT.usage;
  }
  if (target.kind === 'self') {
    if (target.reason) deps.stderr(target.reason);
    return null;
  }
  if (options.cwd) {
    deps.stderr(`--cwd names a directory on this machine; ${target.label} picks the worker's directory itself. Drop --cwd.`);
    return WORKER_EXIT.usage;
  }
  const started = await startRemoteWorker({
    machine: target.machine, needs, issueId: input.issueId, prompt: input.prompt, parentId: input.parentId,
    model: options.model, harness: options.harness, effort: options.effort, readOnly: options.readOnly === true, name: options.name,
    cwd: deps.cwd(), pushFirst: options.pushFirst === true, ignoreUnpushed: options.ignoreUnpushed === true,
  }, target, remote, deps.stderr);
  if ('error' in started) {
    deps.stderr(started.error);
    return WORKER_EXIT.usage;
  }
  if (options.detach) {
    deps.stdout(started.id);
    return WORKER_EXIT.done;
  }
  const outcome = await deps.waitForWorkerReport(started.id, { afterSeq: 0, timeoutMs: input.timeoutMs });
  const code = reportOutcome(started.id, outcome, deps);
  if (options.stopAfterReport && outcome.kind === 'report') {
    await stopRemoteWorker(started.id, remote).catch((error: unknown) => {
      deps.stderr(`Could not stop ${started.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return code;
}

async function requireWorker(id: string, deps: WorkerCliDeps): Promise<boolean> {
  if (!WORKER_ID_RE.test(id)) {
    deps.stderr(`${id} is not a worker id (expected agent-<issue>-worker-<n>).`);
    return false;
  }
  if (!(await deps.workerExists(id))) {
    deps.stderr(`No worker ${id} under ~/.overdeck/agents/.`);
    return false;
  }
  return true;
}

export async function workerWaitCommand(
  id: string,
  options: { after?: string; timeout?: string },
  deps: WorkerCliDeps,
): Promise<number> {
  if (!(await requireWorker(id, deps))) return WORKER_EXIT.usage;
  const timeoutMs = parseSeconds(options.timeout, '--timeout', deps);
  if (timeoutMs === 'invalid') return WORKER_EXIT.usage;
  let afterSeq: number | undefined;
  if (options.after !== undefined) {
    afterSeq = Number(options.after);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      deps.stderr(`--after must be a report sequence number; got ${options.after}.`);
      return WORKER_EXIT.usage;
    }
  }
  const outcome = await deps.waitForWorkerReport(id, { afterSeq, timeoutMs });
  return reportOutcome(id, outcome, deps, afterSeq);
}

export async function workerReportCommand(
  id: string,
  options: { file?: string; stdin?: boolean; status?: string },
  deps: WorkerCliDeps,
): Promise<number> {
  if (!(await requireWorker(id, deps))) return WORKER_EXIT.usage;
  // An agent may report only as itself; no OVERDECK_AGENT_ID means an operator shell.
  const caller = deps.env.OVERDECK_AGENT_ID?.trim();
  if (caller && caller.toLowerCase() !== id.toLowerCase()) {
    deps.stderr(`${caller} may not record a report for ${id}: a worker reports only for itself.`);
    return WORKER_EXIT.usage;
  }
  if (Boolean(options.file) === Boolean(options.stdin)) {
    deps.stderr('Pass exactly one of --file <path> or --stdin.');
    return WORKER_EXIT.usage;
  }
  const status = options.status ?? 'done';
  if (!isWorkerReportStatus(status)) {
    deps.stderr(`--status must be done, blocked or failed; got ${status}.`);
    return WORKER_EXIT.usage;
  }
  let body: string;
  try {
    body = options.file ? await deps.readFile(options.file) : await deps.readStdin();
  } catch (error) {
    deps.stderr(`Cannot read the report: ${error instanceof Error ? error.message : String(error)}`);
    return WORKER_EXIT.usage;
  }
  if (!body.trim()) {
    deps.stderr('The report is empty.');
    return WORKER_EXIT.usage;
  }
  try {
    const seq = await deps.writeWorkerReport(id, { body, status });
    deps.stderr(`report ${seq} recorded`);
  } catch (error) {
    deps.stderr(`Could not record the report: ${error instanceof Error ? error.message : String(error)}`);
    return WORKER_EXIT.usage;
  }
  if (deps.isChromeHelper(id)) {
    await deps.stopThroughDashboard(id).catch((error: unknown) => {
      deps.stderr(`The report is recorded, but ${id} still runs: ${error instanceof Error ? error.message : String(error)}. Stop it with pan kill ${id}`);
    });
  }
  return WORKER_EXIT.done;
}

export function livenessLabel(verdict: LivenessVerdict): string {
  if (verdict.alive) return 'running';
  return isConfirmedDead(verdict) ? 'stopped' : 'unknown';
}

/** A worker that runs elsewhere: what its receipt says. */
function standInLabel({ state, a2a, ownerWrite, unreachableSince }: NonNullable<WorkerListing['standIn']>): string {
  if (state !== 'running') return 'stopped';
  if (unreachableSince !== null) return 'disconnected';
  if (ownerWrite) return 'waiting for the one that writes there';
  return a2a ? `waiting for ${a2a.agentId}` : 'running';
}

export async function workerListCommand(
  options: { issue?: string; parent?: string; work?: string; json?: boolean },
  deps: WorkerCliDeps,
): Promise<number> {
  const listings = await deps.listWorkers({
    ...(options.issue ? { issueId: resolveIssueId(options.issue) } : {}),
    ...(options.parent ? { parentId: options.parent } : {}),
    ...(options.work ? { workId: options.work } : {}),
  });
  const waits = listings.length > 0 ? await deps.approvalWaits?.() : undefined;
  const reservations = new Map(listings.flatMap(({ id }) => {
    const reservation = deps.reservationOf?.(id) ?? null;
    return reservation ? [[id, reservation] as const] : [];
  }));
  const aboutOf = ({ facts, standIn, queued }: WorkerListing) => facts ?? standIn ?? queued;
  const stateOf = async ({ id, standIn, queued }: WorkerListing): Promise<string> => {
    if (standIn) return standInLabel(standIn);
    if (queued) return await stillQueued(id) ? `waiting for ${queued.target}` : 'stopped';
    return livenessLabel(await deps.isAlive(id).catch(() => ({ alive: false, reason: 'runtime-indeterminate' }) as const));
  };
  const rows = await Promise.all(listings.map(async (listing) => ({
    id: listing.id,
    issue: aboutOf(listing)?.issueId ?? null,
    parent: aboutOf(listing)?.parentId ?? null,
    name: aboutOf(listing)?.name ?? null,
    readOnly: listing.facts?.readOnly ?? null,
    ...(listing.facts?.work ? { work: listing.facts.work } : {}),
    state: await stateOf(listing),
    approvalWait: waits?.get(listing.id) ?? null,
    latestReport: listing.latestReport ? { seq: listing.latestReport.seq, status: listing.latestReport.status, at: listing.latestReport.at } : null,
    ...(reservations.has(listing.id) ? { reservation: reservations.get(listing.id) } : {}),
  })));

  if (options.json) {
    deps.stdout(JSON.stringify(rows, null, 2));
    return WORKER_EXIT.done;
  }
  if (rows.length === 0) {
    deps.stderr('No workers.');
    return WORKER_EXIT.done;
  }
  // Without a reservation the table is as before: no hard budget covers these workers.
  const budgetCell = (cell: string) => (reservations.size > 0 ? [cell] : []);
  const table = [
    ['ID', 'ISSUE', 'PARENT', 'STATE', ...budgetCell('BUDGET'), 'REPORT'],
    ...rows.map((row) => [
      row.id,
      row.issue ?? '-',
      row.parent ?? '-',
      row.approvalWait && row.state !== 'stopped' ? row.approvalWait : row.state,
      ...budgetCell(row.reservation ? `${formatDisplayCost(row.reservation.reservedUsd)} reserved, ${formatDisplayCost(row.reservation.recordedUsd)} recorded` : '-'),
      row.latestReport ? `#${row.latestReport.seq} ${row.latestReport.status}` : '-',
    ]),
  ];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((cells) => cells[column]!.length)));
  for (const cells of table) deps.stdout(cells.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd());
  return WORKER_EXIT.done;
}

export interface WorkerRegisterOptions {
  source?: string;
  externalId?: string;
  harness?: string;
  model?: string;
  cwd?: string;
  issue?: string;
  parent?: string;
  label?: string;
  pid?: string;
  transcript?: string;
  sessionId?: string;
  json?: boolean;
}

/**
 * `pan worker register` (W19): record an externally spawned agent. Calls the
 * registration core directly (the CLI and the server share one core). A
 * repeat registration of the same source and external id prints the existing
 * id and writes nothing.
 */
export async function workerRegisterCommand(options: WorkerRegisterOptions, deps: WorkerCliDeps): Promise<number> {
  const absolute = (path: string | undefined) => (path ? resolve(deps.cwd(), path) : undefined);
  const parsed = parseExternalRegisterFields({
    source: options.source,
    externalId: options.externalId,
    harness: options.harness,
    model: options.model,
    cwd: absolute(options.cwd),
    issue: options.issue,
    parent: options.parent,
    label: options.label,
    pid: options.pid,
    transcript: absolute(options.transcript),
    sessionId: options.sessionId,
  });
  if (!parsed.ok) {
    deps.stderr(`Cannot register: ${parsed.error}.`);
    return WORKER_EXIT.usage;
  }
  let result: { id: string; created: boolean };
  try {
    result = await deps.registerExternal(parsed.value);
  } catch (error) {
    deps.stderr(`Could not record the registration: ${error instanceof Error ? error.message : String(error)}`);
    return WORKER_EXIT.usage;
  }
  if (options.json) deps.stdout(JSON.stringify(result));
  else {
    deps.stdout(result.id);
    if (!result.created) deps.stderr(`${result.id} was already registered; nothing written`);
  }
  return WORKER_EXIT.done;
}

export function registerWorkerCommands(program: Command, deps: () => WorkerCliDeps = defaultWorkerCliDeps): void {
  const worker = program
    .command('worker')
    .description('Registered workers: spawn an issue-linked agent and get its report back; register external agents');

  worker
    .command('run')
    .description('Start a worker for an issue and wait for its report (exit 0 done, 4 blocked/failed, 2 no report, 3 timeout, 1 error)')
    .option('--issue <id>', 'Issue the worker belongs to (required)')
    .option('--prompt <text>', 'The brief, inline')
    .option('--brief <file>', 'The brief, from a file')
    .option('--model <model>', 'Model override (default: roles.worker.model; required when --harness cannot run that model); custom:<gateway>/<model id> for a custom gateway')
    .option('--harness <harness>', "Harness override (default: routed from the model); it must be able to run the worker's model")
    .option('--effort <level>', 'Reasoning effort: low | medium | high | xhigh | max (defaults to roles.worker.effort)')
    .option('--read-only', 'Run in the issue workspace with git writes blocked')
    .option('--cwd <path>', 'Working directory inside the issue workspace')
    .option('--repo <key>', 'In a workspace with several repositories: the one to work in')
    .option('--parent <id>', 'Spawning agent or conversation (default: $OVERDECK_AGENT_ID, then $OVERDECK_CONVERSATION)')
    .option('--name <label>', 'Label shown in the Agents Directory')
    .option('--detach', 'Print the worker id and return without waiting')
    .option('--timeout <seconds>', 'Stop waiting after this many seconds (exit 3; the worker keeps running)')
    .option('--stop-after-report', 'Stop the worker after its first report')
    .option('--chrome', "Start a helper in the operator's own Chrome for this one task; it stops after its report")
    .option('--machine <label|auto>', 'Run on a linked machine (label or environment id), or auto to place it by load')
    .option('--needs <tags>', 'Comma-separated capability tags the machine must have (docker, gpu, ios-sim, …)')
    .option('--push-first', 'With --machine: push unpushed commits before starting on the other machine')
    .option('--ignore-unpushed', 'With --machine: start even though local commits are not pushed')
    .option('--a2a <agent>', 'Send the brief to this registered external agent (pan worker a2a list) and wait for its reply')
    .option('--fresh-context', 'With --a2a: start a new conversation with the agent')
    .option('--capability <tags>', 'Comma-separated capabilities that the agent must have, all of them (pan agents list shows them); refused when nobody has them. write:<vendor> asks the one agent that may change something there')
    .option('--account <name>', 'With --capability write:<vendor>: the account there, when the vendor has several')
    .option('--target <id>', 'Give the brief to this agent, by its id from pan agents list')
    .option('--task-type <kind>', 'The kind of work in a word or two, such as review; the fleet policy can say what it needs and who gets it')
    .addHelpText('after', '\nCodex workers: in the Workspace and Auto-review permission modes, a writable worker can commit when its directory is a linked git worktree (the default) or inside one. In a standalone repository those modes keep .git read-only, so the commit needs an approval or fails. Full access has no such limits. If a Codex turn ends with an error, the worker records a failed report (exit 4) and stops.')
    .action(async (options: WorkerRunOptions) => exitCli(await workerRunCommand(options, deps())));

  worker
    .command('wait <worker-id>')
    .description('Wait for a worker\'s report (same exit codes as run); the status line names its seq')
    .option('--after <seq>', 'Return the next report after this seq (default: the newest report, whenever written)')
    .option('--timeout <seconds>', 'Stop waiting after this many seconds (exit 3)')
    .action(async (id: string, options: { after?: string; timeout?: string }) =>
      exitCli(await workerWaitCommand(id, options, deps())));

  worker
    .command('report <worker-id>')
    .description('Record a worker\'s report (run by the worker itself)')
    .option('--file <path>', 'Read the Markdown report from a file')
    .option('--stdin', 'Read the Markdown report from stdin')
    .option('--status <status>', 'done | blocked | failed (default: done)')
    .action(async (id: string, options: { file?: string; stdin?: boolean; status?: string }) =>
      exitCli(await workerReportCommand(id, options, deps())));

  worker
    .command('list')
    .description('List workers with their parent, live state and newest report')
    .option('--issue <id>', 'Only this issue\'s workers')
    .option('--parent <id>', 'Only workers of this parent')
    .option('--work <id>', 'Only workers for this work of a managed bot (mbw_...)')
    .option('--json', 'Print JSON')
    .action(async (options: { issue?: string; parent?: string; work?: string; json?: boolean }) =>
      exitCli(await workerListCommand(options, deps())));

  worker
    .command('register')
    .description('Record an agent another tool launched so the Agents Directory shows it (read-only; prints its id)')
    .option('--source <name>', 'Who launched it ([a-z0-9-], not codex-plugin) (required)')
    .option('--external-id <id>', 'The launcher\'s id for it (required)')
    .option('--harness <harness>', 'codex, claude-code, … (required)')
    .option('--model <model>', 'Model it runs')
    .option('--cwd <path>', 'Its working directory')
    .option('--issue <id>', 'Issue it works on')
    .option('--parent <id>', 'Spawning agent id, conversation tmux session, or claude-session:<uuid>')
    .option('--label <text>', 'Label shown in the Agents Directory')
    .option('--pid <n>', 'Its process id (liveness is read from it)')
    .option('--transcript <path>', 'Its transcript file')
    .option('--session-id <id>', 'Its session or thread id')
    .option('--json', 'Print { id, created }')
    .action(async (options: WorkerRegisterOptions) => exitCli(await workerRegisterCommand(options, deps())));

  registerA2aCommands(worker);
}
