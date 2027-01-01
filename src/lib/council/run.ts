/**
 * Asking a council and collecting its answers (PAN-7669).
 *
 * Every member gets the same prompt, byte for byte, and runs as a read-only worker in the council's one tree.
 * A member that does not start, launches as something else, exits, idles or is stopped counts as "no answer"
 * with the reason; the others go on.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect } from 'effect';

import { getAgentState as readAgentState, type AgentState } from '../agents/agent-state-read.js';
import { isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { listWorkers as listAllWorkers, type WorkerListing } from '../agents/worker/list.js';
import type { WorkerReport } from '../agents/worker/report.js';
import { startWorker as startRegisteredWorker } from '../agents/worker/start.js';
import {
  WAIT_IDLE_GRACE_MS,
  WAIT_STARTUP_GRACE_MS,
  fetchLastAssistantMessageFromDashboard,
  waitForWorkerReport as waitForReport,
  type WaitOptions,
  type WaitOutcome,
} from '../agents/worker/wait.js';
import { packageRoot } from '../paths.js';
import { buildTrackerTextEnvelope } from '../tracker/untrusted-text.js';
import {
  councilWorkers,
  createTree as createCouncilTree,
  memberWorkerName,
  newCouncilId,
  readRounds,
  readStartFailure,
  removeTree as removeCouncilTree,
  workerIssueId,
  writeCouncil,
  writeStartFailure,
  type CouncilFacts,
  type CouncilMember,
  type CreateTreeInput,
} from './home.js';
import { makerOf } from './roster.js';

export interface RunDeps {
  startWorker?: typeof startRegisteredWorker;
  waitForWorkerReport?: (id: string, options: WaitOptions) => Promise<WaitOutcome>;
  listWorkers?: (filter: { issueId: string }) => Promise<WorkerListing[]>;
  isAlive?: (id: string) => Promise<LivenessVerdict>;
  idleAgeMs?: (id: string) => number | null | Promise<number | null>;
  lastMessage?: (id: string) => Promise<string | null>;
  getAgentState?: (id: string) => Pick<AgentState, 'harness' | 'model' | 'status'> | null;
  stopWorker?: (id: string) => Promise<void>;
  readRoleText?: () => Promise<string>;
  createTree?: typeof createCouncilTree;
  removeTree?: typeof removeCouncilTree;
}

export async function defaultIsAlive(id: string): Promise<LivenessVerdict> {
  const { isAlive } = await import('../agents/liveness.js');
  return isAlive(id);
}

/** Loading the runtime registry is what lets a CLI process see an agent's activity (PAN-4595): without it every member looks busy. */
export async function defaultIdleAge(id: string): Promise<number | null> {
  const [{ idleAgeMs }] = await Promise.all([import('../agents/liveness.js'), import('../runtimes/index.js')]);
  return idleAgeMs(id);
}

async function defaultStopWorker(id: string): Promise<void> {
  const { stopAgent } = await import('../agents/termination.js');
  await Effect.runPromise(stopAgent(id, 'operator'));
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const REVIEW_PART = `## This is a review

Give your answer as a list of findings, the most serious first. Each finding names the file and the line, what goes wrong and when, and the smallest change that would put it right. Leave out matters of taste. If you find nothing wrong, say so and name what you checked.`;

const SCORE_PART = 'End with one line `Score: <n>/10` for the work as a whole, and one sentence that says what keeps it from a 10.';

/** Opens the asker's own part of the prompt; the saved record starts reading there. */
export const QUESTION_HEADING = '## The question\n\n';

export interface CouncilQuote {
  /** Where the text comes from, for example a file name. */
  name: string;
  text: string;
}

/** The one prompt of a council. Build it once: each quote's envelope has a random mark. */
export function buildPrompt(input: { roleText: string; kind: CouncilFacts['kind']; score: boolean; brief: string; quotes: CouncilQuote[] }): string {
  return [
    input.roleText.trim(),
    ...(input.kind === 'review' ? [REVIEW_PART] : []),
    ...(input.score ? [SCORE_PART] : []),
    `${QUESTION_HEADING}${input.brief.trim()}`,
    ...input.quotes.map((quote) => `## Quoted text: ${quote.name}\n\n${buildTrackerTextEnvelope({ source: 'council', kind: quote.name, text: quote.text })}`),
  ].join('\n\n');
}

export interface StartCouncilInput {
  project: CreateTreeInput['project'];
  issueId: string | null;
  title: string;
  kind: CouncilFacts['kind'];
  score: boolean;
  parentId: string | null;
  at?: string;
  brief: string;
  quotes: CouncilQuote[];
  members: CouncilMember[];
}

export interface StartedCouncil {
  facts: CouncilFacts;
  warnings: string[];
  /** Members that did not start, with the reason. */
  failures: { letter: string; reason: string }[];
}

async function startMember(facts: CouncilFacts, member: CouncilMember, prompt: string, deps: RunDeps): Promise<string | null> {
  const getAgentState = deps.getAgentState ?? readAgentState;
  const stop = (id: string): Promise<void> => (deps.stopWorker ?? defaultStopWorker)(id).catch(() => {});
  let id: string;
  try {
    const started = await (deps.startWorker ?? startRegisteredWorker)(
      {
        issueId: workerIssueId(facts),
        prompt,
        parentId: facts.parentId,
        model: member.model,
        harness: member.harness,
        readOnly: true,
        mustStart: true,
        name: memberWorkerName(facts.id, member.letter),
      },
      { resolveWorkspace: () => facts.tree },
    );
    id = started.id;
  } catch (error) {
    // A start refused before the launch has no state, so there is nothing to stop.
    const failedId = (error as { workerId?: unknown }).workerId;
    if (typeof failedId === 'string' && getAgentState(failedId)) await stop(failedId);
    return `did not start: ${message(error)}`;
  }
  const state = getAgentState(id);
  if (state?.harness === member.harness && state.model && makerOf(state.model) === member.maker) return null;
  await stop(id);
  return `launched as ${state?.harness ?? 'unknown'}/${state?.model ?? 'unknown'}, not as ${member.harness}/${member.model}, and was stopped`;
}

/** Creates the tree, stores the facts and starts every member. Throws when none of them starts. */
export async function startCouncil(input: StartCouncilInput, deps: RunDeps = {}): Promise<StartedCouncil> {
  const removeTree = deps.removeTree ?? removeCouncilTree;
  const now = new Date();
  const id = newCouncilId(now);
  const roleText = await (deps.readRoleText ?? (() => readFile(join(packageRoot, 'roles', 'council-member.md'), 'utf-8')))();
  const prompt = buildPrompt({ ...input, roleText });
  const { tree, commits, warnings } = await (deps.createTree ?? createCouncilTree)({
    councilId: id, project: input.project, issueId: input.issueId, ...(input.at ? { at: input.at } : {}),
  });

  const facts: CouncilFacts = {
    id,
    issueId: input.issueId,
    projectKey: input.project.key,
    title: input.title,
    kind: input.kind,
    score: input.score,
    parentId: input.parentId,
    tree,
    commits,
    briefSha256: createHash('sha256').update(prompt).digest('hex'),
    createdAt: now.toISOString(),
    members: input.members,
  };
  try {
    await writeCouncil(facts, prompt);
  } catch (error) {
    await removeTree(facts);
    throw error;
  }

  const failures: StartedCouncil['failures'] = [];
  const start = async (member: CouncilMember): Promise<void> => {
    const reason = await startMember(facts, member, prompt, deps);
    if (reason === null) return;
    await writeStartFailure(id, member.letter, reason);
    failures.push({ letter: member.letter, reason });
  };
  // The first member alone: Herdr looks for the terminal workspace and then creates it, without a lock, so
  // members started at once could each open one.
  const [first, ...rest] = input.members;
  await start(first!);
  await Promise.all(rest.map(start));

  if (failures.length === input.members.length) {
    const kept = await removeTree(facts);
    const reasons = failures.map(({ letter, reason }) => `\n  ${letter}: ${reason}`).join('');
    throw new Error(`No member of council ${id} started.${reasons}${kept ? `\n${kept}` : ''}`);
  }
  return { facts, warnings, failures };
}

export interface MemberState {
  letter: string;
  model: string;
  maker: string;
  workerId: string | null;
  /** The number of its newest report of any status, 0 without one. */
  reportSeq: number;
  state: 'answered' | 'no-answer' | 'working';
  /** The answer in the current round, or the last one of a member that a later round could not reach. */
  answer: WorkerReport | null;
  /** True when `answer` is from before the current round. */
  earlier: boolean;
  /** Why there is no answer. */
  reason: string | null;
  /** What a member without an answer said last: a blocked or failed report, or its last message. */
  text: string | null;
}

/** Where every member stands now, read from its reports and its live state. */
export async function readMembers(
  facts: CouncilFacts,
  deps: RunDeps = {},
  outcomes: ReadonlyMap<string, WaitOutcome> = new Map(),
): Promise<MemberState[]> {
  const workers = await councilWorkers(facts, deps.listWorkers ?? listAllWorkers);
  const round = (await readRounds(facts.id)).at(-1);
  return Promise.all(facts.members.map(async ({ letter, model, maker }): Promise<MemberState> => {
    const worker = workers.get(letter);
    const base = { letter, model, maker, workerId: worker?.id ?? null, reportSeq: worker?.latestReport?.seq ?? 0, answer: null, earlier: false, reason: null, text: null };
    const none = (reason: string, text: string | null = null): MemberState => ({ ...base, state: 'no-answer', reason, text });

    const startFailure = await readStartFailure(facts.id, letter);
    if (startFailure) return none(startFailure);
    if (!worker) return none('did not start');

    // A round leaves out a member that was already gone; its earlier answer still stands.
    const after = round?.after[letter];
    const report = worker.latestReport;
    if (report && report.seq > (after ?? 0)) {
      if (report.status !== 'done') return none(`reported ${report.status}`, report.body);
      return { ...base, state: 'answered', answer: report, earlier: round !== undefined && after === undefined };
    }

    if ((deps.getAgentState ?? readAgentState)(worker.id)?.status === 'stopped') return none('stopped');
    const outcome = outcomes.get(letter);
    if (outcome?.kind === 'exited-without-report') return none('exited without a report', outcome.lastAssistantMessage);
    if (outcome?.kind === 'idle-without-report') return none('is idle without a report', outcome.lastAssistantMessage);
    const lastMessage = () => (deps.lastMessage ?? fetchLastAssistantMessageFromDashboard)(worker.id).catch(() => null);
    // Right after the launch the harness may not be in its pane yet.
    const started = Date.now() - Date.parse(facts.createdAt) >= WAIT_STARTUP_GRACE_MS;
    if (started && isConfirmedDead(await (deps.isAlive ?? defaultIsAlive)(worker.id))) return none('exited without a report', await lastMessage());
    // The same limit as the wait's, so that show, round and save do not wait for a member that has given up.
    // Idle time from before the last question does not count.
    const asked = Date.parse(round && after !== undefined ? round.at : facts.createdAt);
    const idle = await (deps.idleAgeMs ?? defaultIdleAge)(worker.id);
    if (idle !== null && Math.min(idle, Date.now() - asked) > WAIT_IDLE_GRACE_MS) return none('is idle without a report', await lastMessage());
    return { ...base, state: 'working' };
  }));
}

/** Waits until every member has answered, is known not to, or the time is over. */
export async function waitForCouncil(facts: CouncilFacts, options: { timeoutMs: number | null }, deps: RunDeps = {}): Promise<MemberState[]> {
  const wait = deps.waitForWorkerReport ?? ((id: string, waitOptions: WaitOptions) => waitForReport(id, waitOptions, { idleAgeMs: deps.idleAgeMs ?? defaultIdleAge }));
  const round = (await readRounds(facts.id)).at(-1);
  const working = (await readMembers(facts, deps)).filter((member) => member.state === 'working');
  const outcomes = await Promise.all(working.map(async ({ letter, workerId }) =>
    [letter, await wait(workerId!, { afterSeq: round?.after[letter] ?? 0, timeoutMs: options.timeoutMs })] as const));
  return readMembers(facts, deps, new Map(outcomes));
}

/** Stops the members that still run and removes the tree. The answers stay with the workers. */
export async function stopCouncil(facts: CouncilFacts, deps: RunDeps = {}): Promise<{ stopped: string[]; problems: string[] }> {
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const stopWorker = deps.stopWorker ?? defaultStopWorker;
  const stopped: string[] = [];
  const problems: string[] = [];
  const workers = await councilWorkers(facts, deps.listWorkers ?? listAllWorkers);
  await Promise.all([...workers].map(async ([letter, { id }]) => {
    try {
      if (isConfirmedDead(await isAlive(id))) return;
      await stopWorker(id);
      stopped.push(letter);
    } catch (error) {
      problems.push(`Could not stop ${letter} (${id}): ${message(error)}`);
    }
  }));
  const kept = await (deps.removeTree ?? removeCouncilTree)(facts);
  if (kept) problems.push(kept);
  return { stopped: stopped.sort(), problems };
}
