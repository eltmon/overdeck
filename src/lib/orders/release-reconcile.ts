/**
 * PAN-6944: the release reconciliation pass for task waits. Deacon-lite runs it beside its
 * 60-second patrol (`runDeaconLite`). When a release a pending task waits on is verified, the
 * pass hands the verified tag and commit to the issue's work agent once.
 *
 * Ownership. This module owns the delivery of a newly verified release to a consumer session,
 * and the "every remaining task waits on a release" test that the stuck-agent nudge reads
 * (`remainingTasksWaitOnRelease`). The evidence read is `readReleaseEvidence`; the receipt is
 * `pinReleaseReceipt`; the delivered text is `buildReleaseConsumeContext`.
 *
 * How a pass runs:
 *   1. It rebuilds the waits from scratch: every pending plan item with `releasePrereqs` of every
 *      work agent's issue (swarm slots excluded). Nothing is kept between passes except an
 *      in-memory "resume attempted" set, so a dashboard restart rebuilds the same waits.
 *      An item whose receipt already names the agent's current session is skipped before any read.
 *   2. Identical (project, issue, tag) triples are read once, at most `RELEASE_READ_CONCURRENCY`
 *      reads at a time, each limited to `RELEASE_READ_TIMEOUT_MS` (a late read counts as a
 *      retryable error). A pass never starts while the previous one is still running.
 *   3. For an agent with ready items, under the issue's task-state lock (the lock `pan task claim`
 *      takes) it re-reads the agent and the plan and checks: the same session, no pause or gate
 *      (paused, troubled, stopped by the operator, failure backoff), no recorded deliberate stop,
 *      each item still pending (a claim acknowledges consumption) at the same plan revision, and
 *      the budget preflight. It then pins the receipt (with `itemId`, so dispatch accepts it).
 *   4. Outside the lock (the agent's own claim must not wait on a delivery): an alive, idle
 *      session gets one `messageAgent` delivery; a confirmed-dead session whose record is no
 *      longer `running` gets one `resumeAgent` call carrying the same text. A dead `running` row
 *      belongs to `resumeCrashedWorkAgents`, so this pass leaves it alone. An operator-stopped or
 *      paused session gets nothing. A busy or indeterminate session is retried next pass.
 *   5. After a delivered or queued outcome (or a resume attempt), the receipt is pinned again with
 *      `notifiedSession`, which suppresses a second delivery to that session across restarts.
 *      A thrown or failed delivery records nothing: the next pass re-checks the claim and the
 *      session before it retries, and claim serialization prevents duplicate execution.
 *
 * Failure behavior. `reconcileReleaseWaits` never rejects: an unreadable plan, journal or lock
 * skips that issue for this pass and returns a line naming why. A waiting, refused or errored
 * read delivers nothing. A plan with no `releasePrereqs` reads nothing remote.
 */
import type { ReleasePrereq } from '@overdeck/contracts';

import type { AgentState } from '../agents/agent-state-read.js';
import type { MessageDeliveryOutcome } from '../agents/messaging.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import { isOpenItem, waitingItems } from '../xbrief/release-waits.js';
import type { XBriefDocument, XBriefItem } from '../xbrief/types.js';
import { releasePrereqKey } from './eligibility.js';
import { pinnedReleaseEvidence } from './release-dispatch-evidence.js';
import type { ReleaseEvidence, ReleaseEvidenceResult, ReleaseReceipt, ReleaseReceiptKey } from './release-prereqs.js';

export const RELEASE_READ_CONCURRENCY = 4;
export const RELEASE_READ_TIMEOUT_MS = 15_000;
/** How long the pass waits for the task-state lock before it skips the issue until the next pass. */
const LOCK_TIMEOUT_MS = 5_000;
const CALLER = 'release-reconcile';
const NAME = 'reconcileReleaseWaits';

export type SessionLiveness = 'alive' | 'dead' | 'unknown';

export interface ReleaseReconcileDeps {
  listWorkAgents(): AgentState[];
  getAgentState(agentId: string): AgentState | null;
  /** The consumer plan with continue-file statuses applied (claims show as non-pending). */
  readPlan(workspace: string): XBriefDocument | null;
  readEvidence(prereq: ReleasePrereq): Promise<ReleaseEvidenceResult>;
  receiptKey(doc: XBriefDocument, item: XBriefItem): ReleaseReceiptKey;
  readPinned(issueId: string, key: ReleaseReceiptKey, workspace: string): ReleaseReceipt | null;
  pin(issueId: string, receipt: ReleaseReceipt, workspace: string): ReleaseReceipt;
  withIssueLock<T>(workspace: string, fn: () => Promise<T>): Promise<T>;
  liveness(agentId: string): Promise<SessionLiveness>;
  isIdle(agentId: string): boolean;
  /** The pause/gate reason that forbids an autonomous delivery or resume, or null. */
  gateBlock(agent: AgentState): string | null;
  /** True when a deliberate stop (an operator stop or pause) is recorded for the agent's launch generation. */
  hasRecordedStop(agent: AgentState): boolean;
  /** Null when the budget admits work for the issue, else the refusal. */
  budgetRefusal(agent: AgentState): string | null;
  consumeContext(issueId: string, workspace: string, plan: Pick<XBriefDocument['plan'], 'items'>): string;
  messageAgent(agentId: string, message: string, caller: string): Promise<MessageDeliveryOutcome>;
  resumeAgent(agentId: string, message: string): Promise<{ success: boolean; error?: string }>;
}

interface Wait {
  item: XBriefItem;
  key: ReleaseReceiptKey;
  receipt: ReleaseReceipt | null;
}

interface AgentWaits {
  agent: AgentState;
  issueId: string;
  workspace: string;
  session: string;
  waits: Wait[];
}

let passInFlight = false;
/** `<receipt key>|<session>` pairs this process already tried to resume: one attempt each. */
const resumeAttempts = new Set<string>();

/** Test seam: forget in-memory state, as a dashboard restart does. */
export function __resetReleaseReconcileForTests(): void {
  passInFlight = false;
  resumeAttempts.clear();
}

/** The session a delivery is recorded against: the agent and its launch generation. */
export function releaseSessionIdentity(agent: Pick<AgentState, 'id' | 'startedAt' | 'lastResumeAt'>): string {
  return `${agent.id}@${agent.startedAt ?? ''}|${agent.lastResumeAt ?? ''}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPendingWait(item: XBriefItem): boolean {
  return item.status === 'pending' && (item.releasePrereqs?.length ?? 0) > 0;
}

function sameKey(a: ReleaseReceiptKey, b: ReleaseReceiptKey): boolean {
  return a.revision === b.revision && a.itemId === b.itemId;
}

/** An issue's main work agent (no swarm slot) with an issue and a workspace. */
function isConsumerAgent(agent: AgentState): agent is AgentState & { issueId: string; workspace: string } {
  return agent.role === 'work' && agent.slotItemId === undefined && agent.slotIndex === undefined
    && Boolean(agent.issueId) && Boolean(agent.workspace);
}

function collectWaits(deps: ReleaseReconcileDeps, lines: string[]): AgentWaits[] {
  const out: AgentWaits[] = [];
  for (const agent of deps.listWorkAgents()) {
    if (!isConsumerAgent(agent)) continue;
    const issueId = agent.issueId.toUpperCase();
    const workspace = agent.workspace;
    try {
      const doc = deps.readPlan(workspace);
      const items = doc?.plan.items.filter(isPendingWait) ?? [];
      if (!doc || items.length === 0) continue;
      const session = releaseSessionIdentity(agent);
      const waits: Wait[] = [];
      for (const item of items) {
        const key = deps.receiptKey(doc, item);
        const receipt = deps.readPinned(issueId, key, workspace);
        if (receipt?.notifiedSession === session) continue;
        waits.push({ item, key, receipt });
      }
      if (waits.length > 0) out.push({ agent, issueId, workspace, session, waits });
    } catch (err) {
      lines.push(`${NAME}: skipped ${issueId}: ${errorText(err)}`);
    }
  }
  return out;
}

/** `run()` or, when it has not settled within `ms`, a retryable error. The timer is always cleared. */
async function readWithTimeout(run: () => Promise<ReleaseEvidenceResult>, ms: number): Promise<ReleaseEvidenceResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ReleaseEvidenceResult>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'error', retryable: true, reason: `the release read did not finish within ${ms / 1000}s` }), ms);
  });
  try {
    return await Promise.race([
      run().catch((err: unknown): ReleaseEvidenceResult => ({ state: 'error', retryable: true, reason: errorText(err) })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(lanes);
  return out;
}

/** One live read per distinct triple across every wait of the pass. */
async function readTriples(all: readonly AgentWaits[], deps: ReleaseReconcileDeps): Promise<Map<string, ReleaseEvidenceResult>> {
  const unique = new Map<string, ReleasePrereq>();
  for (const group of all) {
    for (const wait of group.waits) for (const prereq of wait.key.prereqs) unique.set(releasePrereqKey(prereq), prereq);
  }
  const entries = [...unique.entries()];
  const results = await mapLimit(entries, RELEASE_READ_CONCURRENCY, ([, prereq]) =>
    readWithTimeout(() => deps.readEvidence(prereq), RELEASE_READ_TIMEOUT_MS));
  return new Map(entries.map(([key], index) => [key, results[index]!]));
}

/** The verified evidence for every triple of `wait`, or null when one is not satisfied or differs from its pin. */
function readyEvidence(wait: Wait, results: Map<string, ReleaseEvidenceResult>): ReleaseEvidence[] | null {
  const evidence: ReleaseEvidence[] = [];
  for (const prereq of wait.key.prereqs) {
    const result = results.get(releasePrereqKey(prereq));
    if (result?.state !== 'satisfied') return null;
    const pinned = wait.receipt?.evidence.find((e) => releasePrereqKey(e) === releasePrereqKey(prereq));
    if (pinned && (pinned.object !== result.evidence.object || pinned.commit !== result.evidence.commit)) return null;
    evidence.push(result.evidence);
  }
  return evidence;
}

function deliveryText(issueId: string, items: readonly XBriefItem[], context: string): string {
  const ids = items.map((item) => item.id);
  const claim = ids.map((id) => `\`pan task claim ${issueId} ${id}\``).join(', ');
  return [
    `The release ${ids.length === 1 ? `task ${ids[0]} waits` : `tasks ${ids.join(', ')} wait`} on is now verified.`
      + ` Claim ${ids.length === 1 ? 'it' : 'them'} with ${claim}, then do the work.`,
    '',
    context,
  ].join('\n');
}

interface Ready { item: XBriefItem; receipt: ReleaseReceipt }

/** Under the issue lock: re-check the session, gates, plan revision, claims and budget, then pin. */
async function confirmUnderLock(
  group: AgentWaits,
  ready: ReadonlyArray<{ wait: Wait; evidence: ReleaseEvidence[] }>,
  deps: ReleaseReconcileDeps,
): Promise<{ agent: AgentState; items: Ready[] } | string> {
  return deps.withIssueLock(group.workspace, async () => {
    const fresh = deps.getAgentState(group.agent.id);
    if (!fresh || releaseSessionIdentity(fresh) !== group.session) return 'its session changed during the pass';
    const gate = deps.gateBlock(fresh);
    if (gate) return gate;
    if (deps.hasRecordedStop(fresh)) return 'a deliberate stop is recorded for its session';
    const doc = deps.readPlan(group.workspace);
    if (!doc) return 'its plan is unreadable';
    const confirmed = ready.filter(({ wait }) => {
      const item = doc.plan.items.find((candidate) => candidate.id === wait.item.id);
      return item !== undefined && isPendingWait(item) && sameKey(deps.receiptKey(doc, item), wait.key);
    });
    if (confirmed.length === 0) return 'its ready tasks were claimed or re-planned';
    const budget = deps.budgetRefusal(fresh);
    if (budget) return budget;
    const items = confirmed.map(({ wait, evidence }) => ({
      item: wait.item,
      receipt: wait.receipt ?? deps.pin(group.issueId, {
        version: 1, issue: group.issueId, itemId: wait.item.id, revision: wait.key.revision, evidence,
      }, group.workspace),
    }));
    return { agent: fresh, items };
  }).catch((err: unknown) => `its task-state lock or receipt failed: ${errorText(err)}`);
}

function markNotified(group: AgentWaits, items: readonly Ready[], session: string, deps: ReleaseReconcileDeps): void {
  for (const { receipt } of items) deps.pin(group.issueId, { ...receipt, notifiedSession: session }, group.workspace);
}

async function deliver(group: AgentWaits, agent: AgentState, items: Ready[], deps: ReleaseReconcileDeps): Promise<string | null> {
  const id = agent.id;
  const live = await deps.liveness(id);
  if (live === 'unknown') return null;
  if (live === 'alive' && !deps.isIdle(id)) return null;
  // A dead `running` row is `resumeCrashedWorkAgents`' to resume; a second resume here would race it.
  if (live === 'dead' && (agent.status === 'running' || agent.status === 'starting')) return null;
  const context = deps.consumeContext(group.issueId, group.workspace, { items: items.map((entry) => entry.item) });
  if (!context) return `${NAME}: ${group.issueId} receipt did not read back for ${id}; retrying next pass`;
  const message = deliveryText(group.issueId, items.map((entry) => entry.item), context);
  const ids = items.map((entry) => entry.item.id).join(', ');

  if (live === 'alive') {
    const outcome = await deps.messageAgent(id, message, CALLER);
    if (!outcome.delivered && !outcome.queuedToMail) {
      return `${NAME}: delivery of ${group.issueId} ${ids} to ${id} failed (${outcome.reason ?? 'no reason given'}); retrying next pass`;
    }
    markNotified(group, items, group.session, deps);
    return `${NAME}: ${outcome.delivered ? 'delivered' : 'queued'} the verified release for ${group.issueId} ${ids} to ${id}`;
  }

  const attempt = `${items.map((entry) => entry.item.id).join(',')}|${group.session}`;
  if (resumeAttempts.has(attempt)) return null;
  resumeAttempts.add(attempt);
  const result = await deps.resumeAgent(id, message);
  // The resumed session carries the message; record it so the next pass does not send it again.
  // A failed attempt is recorded against the dead session, so it is never retried, even after a restart.
  const after = result.success ? deps.getAgentState(id) : null;
  markNotified(group, items, after ? releaseSessionIdentity(after) : group.session, deps);
  return result.success
    ? `${NAME}: resumed ${id} with the verified release for ${group.issueId} ${ids}`
    : `${NAME}: resuming ${id} for ${group.issueId} ${ids} failed (${result.error ?? 'no reason given'}); not retried`;
}

async function runPass(deps: ReleaseReconcileDeps): Promise<string[]> {
  const lines: string[] = [];
  const groups = collectWaits(deps, lines);
  if (groups.length === 0) return lines;
  const results = await readTriples(groups, deps);
  for (const group of groups) {
    const ready = group.waits
      .map((wait) => ({ wait, evidence: readyEvidence(wait, results) }))
      .filter((entry): entry is { wait: Wait; evidence: ReleaseEvidence[] } => entry.evidence !== null);
    if (ready.length === 0) continue;
    try {
      const confirmed = await confirmUnderLock(group, ready, deps);
      if (typeof confirmed === 'string') {
        lines.push(`${NAME}: held ${group.issueId} for ${group.agent.id}: ${confirmed}`);
        continue;
      }
      const line = await deliver(group, confirmed.agent, confirmed.items, deps);
      if (line) lines.push(line);
    } catch (err) {
      lines.push(`${NAME}: ${group.issueId} delivery to ${group.agent.id} is uncertain (${errorText(err)}); re-checked next pass`);
    }
  }
  return lines;
}

async function loadDefaultDeps(workAgents: readonly AgentState[]): Promise<ReleaseReconcileDeps> {
  const [prereqs, taskEvidence, consume, read, liveness, gates, events, limits, lock, paths] = await Promise.all([
    import('./release-prereqs.js'),
    import('./release-task-evidence.js'),
    import('../cloister/work-agent-prompt-release.js'),
    import('../agents/agent-state-read.js'),
    import('../agents/liveness.js'),
    import('../agents/agent-state.js'),
    import('../overdeck/event-reads.js'),
    import('../cloister/factory-limits-gate.js'),
    import('../xbrief/task-state-lock.js'),
    import('../pan-dir/paths.js'),
  ]);
  const at = (workspace: string) => ({ workspacePath: () => workspace });
  return {
    listWorkAgents: () => [...workAgents],
    getAgentState: read.getAgentState,
    readPlan: readWorkspacePlanSync,
    readEvidence: (prereq) => prereqs.readReleaseEvidence(prereq),
    receiptKey: taskEvidence.taskReceiptKey,
    readPinned: (issueId, key, workspace) => prereqs.readPinnedReceipt(issueId, key, at(workspace)),
    pin: (issueId, receipt, workspace) => prereqs.pinReleaseReceipt(issueId, receipt, {}, at(workspace)),
    withIssueLock: async (workspace, fn) =>
      lock.withTaskStateLock(await lock.taskStateLockPath(paths.resolvePlanHome(workspace)), fn, { timeoutMs: LOCK_TIMEOUT_MS }),
    liveness: async (agentId) => {
      const verdict = await liveness.isAlive(agentId);
      return verdict.alive ? 'alive' : liveness.isConfirmedDead(verdict) ? 'dead' : 'unknown';
    },
    isIdle: (agentId) => liveness.isSessionAtTurnBoundary(agentId) || liveness.isIdle(agentId),
    gateBlock: (agent) => {
      const decision = gates.decideResumeGate(gates.getAgentResumeGateBlockReason(agent), 'autonomous');
      return decision.decision === 'block' ? decision.reason : null;
    },
    hasRecordedStop: (agent) => events.readRecordedAgentStopAt(agent) !== null,
    budgetRefusal: (agent) => {
      try {
        limits.preflightWorkLaunch({ issueId: agent.issueId!, workspace: agent.workspace!, agentId: agent.id });
        return null;
      } catch (err) {
        return `the budget refused it: ${errorText(err)}`;
      }
    },
    consumeContext: consume.buildReleaseConsumeContext,
    messageAgent: async (agentId, message, caller) => (await import('../agents/messaging.js')).messageAgent(agentId, message, caller),
    resumeAgent: async (agentId, message) => (await import('../agents/resume.js')).resumeAgent(agentId, message, { resumeCause: 'message' }),
  };
}

/**
 * The production deps, or null when no work agent's plan has a pending release wait. The common
 * case (no release prerequisites anywhere) reads only agent states and plans and loads nothing else.
 */
async function defaultDepsIfWaiting(listed?: readonly AgentState[]): Promise<ReleaseReconcileDeps | null> {
  const workAgents = listed ?? (await import('../agents.js')).listAgentStates({ role: 'work' });
  const waiting = workAgents.filter(isConsumerAgent).some((agent) => {
    try {
      return readWorkspacePlanSync(agent.workspace)?.plan.items.some(isPendingWait) ?? false;
    } catch {
      return true; // collectWaits reports the unreadable plan
    }
  });
  return waiting ? loadDefaultDeps(workAgents) : null;
}

/**
 * One reconciliation pass. Never rejects; returns the lines deacon-lite logs. Overlapping calls are
 * skipped. `workAgents` is the caller's already-read agent list (deacon-lite's tick snapshot);
 * without it the pass lists work agents itself. Ignored when `deps` is given.
 */
export async function reconcileReleaseWaits(deps?: ReleaseReconcileDeps, workAgents?: readonly AgentState[]): Promise<string[]> {
  if (passInFlight) return [`${NAME}: the previous pass is still running; skipped`];
  passInFlight = true;
  try {
    const resolved = deps ?? await defaultDepsIfWaiting(workAgents);
    return resolved ? await runPass(resolved) : [];
  } catch (err) {
    return [`${NAME}: pass failed: ${errorText(err)}`];
  } finally {
    passInFlight = false;
  }
}

/**
 * True when the agent's issue has open tasks and every one of them waits on a release, directly
 * or through `blocks` edges, by the pinned receipts alone (no remote read). Deacon-lite skips the
 * stuck-agent nudge then. False for a plan with no release prerequisites, an unreadable plan or
 * journal, or an issue with no open task, so the nudge keeps its old behavior.
 */
export function remainingTasksWaitOnRelease(
  agent: Pick<AgentState, 'issueId' | 'workspace'>,
  readPlan: (workspace: string) => XBriefDocument | null = readWorkspacePlanSync,
): boolean {
  if (!agent.issueId || !agent.workspace) return false;
  try {
    const doc = readPlan(agent.workspace);
    const open = doc?.plan.items.filter(isOpenItem) ?? [];
    if (!doc || open.length === 0 || !open.some((item) => (item.releasePrereqs?.length ?? 0) > 0)) return false;
    const evidence = pinnedReleaseEvidence(agent.issueId, agent.workspace, doc.plan);
    return waitingItems(doc.plan, { evidence, unmet: [] }).length === open.length;
  } catch {
    return false;
  }
}
