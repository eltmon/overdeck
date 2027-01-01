/**
 * Plan critic dispatch (PAN-4341 FR-4, FR-8, FR-10, FR-11, FR-12).
 *
 * `pan plan finalize` calls `dispatchPlanCritic` when the critique gate
 * reports a missing or stale critique. It starts one read-only `worker` on the
 * configured different-family model, checks the launched harness and model
 * against the resolution, waits for the reports, and writes the critique file
 * with the plan digest on line 1. The worker is named `plan-critic-r<N>`, so a
 * re-run waits on a live critic or reuses its finished reports instead of
 * starting another one. A critic that failed to start, or never got past
 * `starting` by the deadline, is stopped, so a re-run starts a new one.
 *
 * PAN-7863: one critic works in two steps. The brief holds the request and the
 * protected scenarios only; its first `done` report is the list of expected
 * behaviors. Only then the draft is written to `step-2.md` in the worker's
 * directory and the critic is told to read it; its second `done` report is the
 * critique. The critic can read the workspace, so what is guaranteed is that
 * Overdeck does not send the draft earlier.
 *
 * Only the CLI dispatches; the complete-planning server only verifies.
 */
import { readFile, writeFile as writeFileAsync } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { Effect } from 'effect';

import { getAgentState as readAgentState, type AgentState } from '../agents/agent-state-read.js';
import type { LivenessVerdict } from '../agents/liveness.js';
import { workerDir } from '../agents/worker/ids.js';
import { listWorkers as listAllWorkers, type WorkerListing } from '../agents/worker/list.js';
import type { MessageDeliveryOutcome } from '../agents/messaging.js';
import { listWorkerReports as listReports, type WorkerReport } from '../agents/worker/report.js';
import { startWorker as startRegisteredWorker, type StartWorkerDeps } from '../agents/worker/start.js';
import { waitForWorkerReport as waitForReport, type WaitOptions, type WaitOutcome } from '../agents/worker/wait.js';
import { packageRoot } from '../paths.js';
import { senderFromEnv } from '../terminal-backends/prompt-guard.js';
import type { PromptSender } from '../terminal-backends/types.js';
import type { TrustedScenario } from '../xbrief/factory-cases.js';
import { defaultScenarioCheckDeps, loadTrustedScenarioManifest } from '../xbrief/factory-cases-load.js';
import { planDigest } from '../xbrief/plan-digest.js';
import type { ExpectedBehavior, XBriefDocument } from '../xbrief/types.js';
import {
  buildCriticDraftMessage,
  buildCriticRequestBrief,
  groundBehaviors,
  parseCriticComparison,
  parseCriticList,
  readBehaviorBlock,
  resolveCriticBehaviors,
  writeBehaviorBlock,
} from './critic-behaviors.js';
import { readIssueRequest as readRequest, type IssueRequest } from './issue-request.js';
import { familyOf, type PlanCriticResolution } from './plan-critic-model.js';
import { critiquePathForRound } from './plan-critique-io.js';

export const PLAN_CRITIC_TIMEOUT_MS = 540_000;

export interface DispatchPlanCriticInput {
  issueId: string;
  workspacePath: string;
  prdPath: string;
  doc: XBriefDocument;
  round: 1 | 2;
  parentId: string;
  critic: Extract<PlanCriticResolution, { ok: true }>;
  /** For both steps together. Default 540 s: inside a 10-minute foreground Bash call. */
  timeoutMs?: number;
}

export type DispatchPlanCriticResult =
  | { kind: 'written'; path: string; workerId: string }
  | { kind: 'running'; workerId: string; message: string }
  | { kind: 'failed'; workerId: string | null; message: string };

export interface DispatchDeps {
  startWorker?: typeof startRegisteredWorker;
  startWorkerDeps?: StartWorkerDeps;
  waitForWorkerReport?: (id: string, options: WaitOptions) => Promise<WaitOutcome>;
  listWorkers?: (filter: { issueId: string }) => Promise<WorkerListing[]>;
  isAlive?: (id: string) => Promise<LivenessVerdict>;
  getAgentState?: (id: string) => AgentState | null;
  stopWorker?: (id: string) => Promise<void>;
  readRoleText?: () => Promise<string>;
  writeFile?: (path: string, content: string) => Promise<void>;
  listWorkerReports?: (id: string) => Promise<WorkerReport[]>;
  readIssueRequest?: (issueId: string) => Promise<IssueRequest>;
  loadScenarios?: (workspacePath: string) => Promise<{ scenarios: TrustedScenario[]; problem: string | null }>;
  messageAgent?: (id: string, text: string, caller: string, options: { sender: PromptSender; dedupKey?: string }) => Promise<MessageDeliveryOutcome>;
  now?: () => number;
  warn?: (message: string) => void;
}

async function defaultIsAlive(id: string): Promise<LivenessVerdict> {
  const { isAlive } = await import('../agents/liveness.js');
  return isAlive(id);
}

async function defaultStopWorker(id: string): Promise<void> {
  const { stopAgent } = await import('../agents/termination.js');
  await Effect.runPromise(stopAgent(id, 'operator'));
}

function defaultReadRoleText(): Promise<string> {
  return readFile(join(packageRoot, 'roles', 'plan-critic.md'), 'utf-8');
}

export function planCriticWorkerName(round: 1 | 2): string {
  return `plan-critic-r${round}`;
}

/** The protected scenarios of the base branch. No manifest means none; an unreadable one is a problem. */
async function defaultLoadScenarios(workspacePath: string): Promise<{ scenarios: TrustedScenario[]; problem: string | null }> {
  try {
    const repoRoot = defaultScenarioCheckDeps.planHome(workspacePath);
    const result = await loadTrustedScenarioManifest(repoRoot, defaultScenarioCheckDeps.baseBranch(repoRoot), defaultScenarioCheckDeps.git);
    if (result.status === 'loaded') return { scenarios: result.manifest.entries.map((entry) => entry.scenario), problem: null };
    if (result.status === 'absent') return { scenarios: [], problem: null };
    return { scenarios: [], problem: result.status === 'invalid' ? result.errors.join('; ') : `${result.reason}: ${result.detail}` };
  } catch (error) {
    return { scenarios: [], problem: errorMessage(error) };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function dispatchPlanCritic(
  input: DispatchPlanCriticInput,
  deps: DispatchDeps = {},
): Promise<DispatchPlanCriticResult> {
  const listWorkers = deps.listWorkers ?? listAllWorkers;
  const listWorkerReports = deps.listWorkerReports ?? listReports;
  const waitForWorkerReport = deps.waitForWorkerReport ?? waitForReport;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const getAgentState = deps.getAgentState ?? readAgentState;
  const stopWorker = deps.stopWorker ?? defaultStopWorker;
  const writeFile = deps.writeFile ?? ((path: string, content: string) => writeFileAsync(path, content, 'utf-8'));
  const messageAgent = deps.messageAgent ?? (async (...args) => (await import('../agents/messaging.js')).messageAgent(...args));
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string) => console.warn(`⚠ ${message}`));
  const timeoutMs = input.timeoutMs ?? PLAN_CRITIC_TIMEOUT_MS;
  const name = planCriticWorkerName(input.round);
  const digest = planDigest(input.doc);
  const stop = (id: string) => stopWorker(id).catch(() => {});
  const alive = async (id: string) => (await isAlive(id).catch(() => null))?.alive === true;
  const fail = async (workerId: string, message: string): Promise<DispatchPlanCriticResult> => {
    await stop(workerId);
    return { kind: 'failed', workerId, message };
  };

  // FR-12: the reports of a finished critic are used as they are; a live one continues at its step.
  // Reports count by order: the first `done` one is the list, the second the critique.
  const existing = await Promise.all(
    (await listWorkers({ issueId: input.issueId }))
      .filter((worker) => worker.facts?.name === name)
      .reverse()
      .map(async ({ id }) => {
        const reports = await listWorkerReports(id);
        const [list, critique] = reports.filter((report) => report.status === 'done');
        return { id, list, critique, refused: reports.some((report) => report.status !== 'done') };
      }),
  );
  let critic = existing.find((worker) => worker.critique);
  if (!critic) {
    for (const worker of existing) {
      if (worker.refused || !(await alive(worker.id))) continue;
      critic = worker;
      break;
    }
  }

  let request: IssueRequest;
  try {
    request = await (deps.readIssueRequest ?? readRequest)(input.issueId);
  } catch (error) {
    // Nobody waits for a live critic after this, so it does not stay behind.
    if (critic) await stop(critic.id);
    return { kind: 'failed', workerId: critic?.id ?? null, message: `could not read the request of ${input.issueId}: ${errorMessage(error)}` };
  }
  const { scenarios, problem: scenarioProblem } = await (deps.loadScenarios ?? defaultLoadScenarios)(input.workspacePath);
  if (scenarioProblem) warn(`Plan critic: the protected scenarios cannot be read, so it works without them: ${scenarioProblem}`);

  const writeCritique = async (workerId: string, list: WorkerReport, critique: WorkerReport): Promise<DispatchPlanCriticResult> => {
    const path = critiquePathForRound(input.prdPath, input.round);
    const listed = parseCriticList(list.body);
    const compared = parseCriticComparison(critique.body);
    const problems = [listed.problem, compared.problem].filter((problem) => problem !== null);
    if (problems.length > 0) warn(`Plan critic ${workerId}: not every expected behavior could be compared with the plan: ${problems.join('; ')}`);
    const entries = compared.results === null
      ? []
      : resolveCriticBehaviors(
          groundBehaviors(listed.list, { requestText: request.text, scenarioIds: new Set(scenarios.map((scenario) => scenario.id)) }),
          compared.results,
          input.doc,
        );
    await writeFile(path, `plan-digest: ${digest}\n\n${critique.body.trim()}\n\n${writeBehaviorBlock(entries)}\n`);
    await stop(workerId);
    return { kind: 'written', path, workerId };
  };
  if (critic?.list && critic.critique) return writeCritique(critic.id, critic.list, critic.critique);

  let workerId = critic?.id ?? null;
  if (!workerId) {
    const roleText = await (deps.readRoleText ?? defaultReadRoleText)();
    const brief = buildCriticRequestBrief({
      roleText,
      issueId: input.issueId,
      round: input.round,
      request,
      scenarios,
      known: input.round === 2 ? await readRoundOneList(input.prdPath) : [],
    });
    try {
      const started = await (deps.startWorker ?? startRegisteredWorker)(
        {
          issueId: input.issueId,
          prompt: brief,
          parentId: input.parentId,
          model: input.critic.model,
          harness: input.critic.harness,
          readOnly: true,
          mustStart: true,
          name,
        },
        { resolveWorkspace: () => input.workspacePath, ...deps.startWorkerDeps },
      );
      workerId = started.id;
    } catch (error) {
      // PAN-7018: a critic whose start failed never got its brief. Left alive, the next run would wait
      // on it. A start refused before the launch has no state, so there is nothing to stop.
      const failedId = (error as { workerId?: unknown }).workerId;
      if (typeof failedId === 'string' && getAgentState(failedId)) await stop(failedId);
      return {
        kind: 'failed',
        workerId: typeof failedId === 'string' ? failedId : null,
        message: `could not start the plan critic: ${errorMessage(error)}`,
      };
    }

    // FR-10: the launched session must be the resolved harness and a different family.
    const state = getAgentState(workerId);
    const launchedHarness = state?.harness ?? 'unknown';
    const launchedModel = state?.model ?? 'unknown';
    if (!state || launchedHarness !== input.critic.harness || familyOf(launchedModel) === input.critic.plannerFamily) {
      return fail(workerId, `critic launched on ${launchedHarness}/${launchedModel}, expected ${input.critic.harness}/${input.critic.model}`);
    }
  }

  // One deadline for both steps.
  const deadline = now() + timeoutMs;
  const waitForDone = async (id: string, afterSeq: number): Promise<{ report: WorkerReport } | { result: DispatchPlanCriticResult }> => {
    const outcome = await waitForWorkerReport(id, { afterSeq, timeoutMs: Math.max(0, deadline - now()) });
    if (outcome.kind === 'timeout') {
      // PAN-7018: only a critic that got its brief is marked running; no wait can end for any other.
      const status = getAgentState(id)?.status;
      if (status && status !== 'running') {
        return { result: await fail(id, `critic ${id} is not running (state: ${status}) and sent no report in ${Math.round(timeoutMs / 1000)} s, so it was stopped; re-run pan plan finalize to start a new one`) };
      }
      return { result: { kind: 'running', workerId: id, message: `critic ${id} still running; re-run pan plan finalize to wait for it` } };
    }
    if (outcome.kind !== 'report') return { result: await fail(id, `critic ${id} ${outcome.kind}: ${outcome.lastAssistantMessage ?? 'no last message'}`) };
    if (outcome.report.status !== 'done') return { result: await fail(id, `critic ${id} reported ${outcome.report.status}: ${outcome.report.body}`) };
    return { report: outcome.report };
  };

  let list = critic?.list;
  if (!list) {
    const first = await waitForDone(workerId, 0);
    if ('result' in first) return first.result;
    list = first.report;
  }

  // Asked first: a message to a stopped agent would start it again.
  if (!(await alive(workerId))) return fail(workerId, `critic ${workerId} stopped after its list of expected behaviors; re-run pan plan finalize to start a new one`);
  const draftPath = join(workerDir(workerId), 'step-2.md');
  await writeFile(draftPath, buildCriticDraftMessage({
    prdRelPath: relative(input.workspacePath, input.prdPath),
    draftJson: JSON.stringify(input.doc, null, 2),
  }));
  const notSent = await sendDraft(messageAgent, workerId, draftPath);
  if (notSent !== null) return fail(workerId, `could not send the draft to critic ${workerId}: ${notSent}`);

  const second = await waitForDone(workerId, list.seq);
  if ('result' in second) return second.result;
  return writeCritique(workerId, list, second.report);
}

/** The behaviors that round 1 wrote, for their IDs. */
async function readRoundOneList(prdPath: string): Promise<ExpectedBehavior[]> {
  return readBehaviorBlock(await readFile(critiquePathForRound(prdPath, 1), 'utf-8').catch(() => ''));
}

/**
 * Tells the critic where the draft is. Null when it was sent, also when an earlier run sent it
 * (`deduplicated`). A message that only went to the mail queue was not sent: nobody would wake the critic.
 */
async function sendDraft(messageAgent: NonNullable<DispatchDeps['messageAgent']>, workerId: string, draftPath: string): Promise<string | null> {
  const text = `Step 2 of the plan critique. Read ${draftPath} and follow it.`;
  const sender = senderFromEnv();
  try {
    const outcome = await messageAgent(workerId, text, 'plan-critic', { sender, dedupKey: `plan-critic-draft:${workerId}` })
      .catch((error: unknown) => {
        // A transport without keys gets one unkeyed retry, as in blocker-wake.ts.
        if (!errorMessage(error).includes('cannot enforce a dedup key')) throw error;
        return messageAgent(workerId, text, 'plan-critic', { sender });
      });
    return outcome.delivered ? null : outcome.reason ?? 'the message was not delivered';
  } catch (error) {
    return errorMessage(error);
  }
}
