/**
 * PAN-6944 release-reconcile: the 60-second pass that hands a verified release to the consumer's
 * work agent once, and the stuck-nudge skip while every remaining task waits on a release.
 * The evidence read, messageAgent and resumeAgent are stubbed; receipts go to a real pipeline
 * journal in a temporary workspace, so a simulated restart reads what the first process wrote.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveOverdeckAgentStateSync, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../helpers/overdeck-test-db.js';
import type { ReleasePrereq } from '../../../../packages/contracts/src/orders.js';
import type { AgentState } from '../../../../src/lib/agents/agent-state-read.js';
import type { ReleaseEvidenceResult } from '../../../../src/lib/orders/release-prereqs.js';
import type { ReleaseReconcileDeps } from '../../../../src/lib/orders/release-reconcile.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

const mocks = vi.hoisted(() => ({
  plan: null as unknown,
  listAgentStates: vi.fn(),
  isIdle: vi.fn(),
  countUnpushedCommits: vi.fn(),
  liveAgentInventory: vi.fn(),
  deliverAgentMessage: vi.fn(async () => ({ ok: true })),
  isAlive: vi.fn(),
  isSessionAtTurnBoundary: vi.fn(),
  readReleaseEvidence: vi.fn(),
  messageAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

// Only checkStuckWorkAgents' own reads are replaced; the reconcile pass takes injected deps.
vi.mock('../../../../src/lib/xbrief/io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/xbrief/io.js')>()),
  readWorkspacePlanSync: () => mocks.plan,
}));
vi.mock('../../../../src/lib/agents.js', () => ({ listAgentStates: mocks.listAgentStates }));
vi.mock('../../../../src/lib/agents/liveness.js', () => ({
  isIdle: mocks.isIdle,
  isAlive: mocks.isAlive,
  isSessionAtTurnBoundary: mocks.isSessionAtTurnBoundary,
  isConfirmedDead: (verdict: { alive: boolean; reason?: string }) => !verdict.alive && verdict.reason !== 'runtime-indeterminate',
}));
vi.mock('../../../../src/lib/agents/delivery.js', () => ({ deliverAgentMessage: mocks.deliverAgentMessage }));
vi.mock('../../../../src/lib/workspaces/git-state.js', () => ({ countUnpushedCommits: mocks.countUnpushedCommits }));
vi.mock('../../../../src/lib/terminal-backends/inventory.js', () => ({ liveAgentInventory: mocks.liveAgentInventory }));
// The production deps (loadDefaultDeps) run for real except for the remote read and the two delivery doors.
vi.mock('../../../../src/lib/orders/release-prereqs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/orders/release-prereqs.js')>()),
  readReleaseEvidence: mocks.readReleaseEvidence,
}));
vi.mock('../../../../src/lib/agents/messaging.js', () => ({ messageAgent: mocks.messageAgent }));
vi.mock('../../../../src/lib/agents/resume.js', () => ({ resumeAgent: mocks.resumeAgent }));
vi.mock('../../../../src/lib/persistent-logger.js', () => ({ logDeaconEvent: vi.fn(), logAgentLifecycle: vi.fn() }));

const { reconcileReleaseWaits, releaseSessionIdentity, __resetReleaseReconcileForTests, RELEASE_READ_TIMEOUT_MS } =
  await import('../../../../src/lib/orders/release-reconcile.js');
const { pinReleaseReceipt, readPinnedReceipt } = await import('../../../../src/lib/orders/release-prereqs.js');
const { taskReceiptKey } = await import('../../../../src/lib/orders/release-task-evidence.js');
const { buildReleaseConsumeContext } = await import('../../../../src/lib/cloister/work-agent-prompt-release.js');
const { tryReadPipelineJournal } = await import('../../../../src/lib/cloister/pipeline-journal.js');
const { decideResumeGate, getAgentResumeGateBlockReason } = await import('../../../../src/lib/agents/agent-state.js');
const { checkStuckWorkAgents, __resetStuckWorkAgentCooldownForTests } = await import('../../../../src/lib/cloister/deacon-lite.js');

const ISSUE = 'SVC-42';
const AGENT = 'agent-svc-42';
const INTERVAL_MS = 60_000;
const ANNOTATED: ReleasePrereq = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const LIGHTWEIGHT: ReleasePrereq = { project: 'tools', issue: 'TOOL-3', tag: 'v1.0.0' };
// An annotated tag names a tag object distinct from its commit; a lightweight tag names the commit itself.
const EVIDENCE = {
  library: { ...ANNOTATED, object: 'a'.repeat(40), commit: 'c'.repeat(40) },
  tools: { ...LIGHTWEIGHT, object: 'd'.repeat(40), commit: 'd'.repeat(40) },
};
const WAITING = (prereq: ReleasePrereq): ReleaseEvidenceResult => ({ state: 'waiting', reason: `Waiting for ${prereq.project} tag ${prereq.tag}` });

let ws: string;
let agent: AgentState;
let tagged: Set<string>;
let planItems: XBriefItem[];

function item(id: string, extra: Partial<XBriefItem> = {}): XBriefItem {
  return { id, title: id, status: 'pending', ...extra } as XBriefItem;
}

function doc(items: XBriefItem[] = planItems): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-20T00:00:00Z' },
    plan: { id: ISSUE, title: 'Consume releases', status: 'approved', items: structuredClone(items), edges: [] },
  } as XBriefDocument;
}

function readFor(prereq: ReleasePrereq): ReleaseEvidenceResult {
  if (!tagged.has(prereq.project)) return WAITING(prereq);
  return { state: 'satisfied', evidence: EVIDENCE[prereq.project as keyof typeof EVIDENCE] };
}

function makeDeps(over: Partial<ReleaseReconcileDeps> = {}): ReleaseReconcileDeps & {
  messageAgent: ReturnType<typeof vi.fn>; resumeAgent: ReturnType<typeof vi.fn>; readEvidence: ReturnType<typeof vi.fn>;
} {
  const at = (path: string) => ({ workspacePath: () => path });
  return {
    listWorkAgents: () => [structuredClone(agent)],
    getAgentState: () => structuredClone(agent),
    readPlan: () => doc(),
    receiptKey: taskReceiptKey,
    readPinned: (issueId, key, path) => readPinnedReceipt(issueId, key, at(path)),
    pin: (issueId, receipt, path) => pinReleaseReceipt(issueId, receipt, {}, at(path)),
    withIssueLock: async (_path, fn) => fn(),
    liveness: async () => 'alive',
    isIdle: () => true,
    gateBlock: (state) => {
      const decision = decideResumeGate(getAgentResumeGateBlockReason(state), 'autonomous');
      return decision.decision === 'block' ? decision.reason : null;
    },
    hasRecordedStop: () => false,
    budgetRefusal: () => null,
    consumeContext: buildReleaseConsumeContext,
    ...over,
    readEvidence: (over.readEvidence as ReturnType<typeof vi.fn>) ?? vi.fn(async (prereq: ReleasePrereq) => readFor(prereq)),
    messageAgent: (over.messageAgent as ReturnType<typeof vi.fn>) ?? vi.fn(async () => ({ delivered: true, queuedToMail: false })),
    resumeAgent: (over.resumeAgent as ReturnType<typeof vi.fn>) ?? vi.fn(async () => ({ success: true })),
  };
}

/** Run the pass every 60 seconds, as deacon-lite does, until `stop()`. */
function cadence(deps: ReleaseReconcileDeps): { lines: string[]; stop: () => void } {
  const lines: string[] = [];
  const timer = setInterval(() => { void reconcileReleaseWaits(deps).then((out) => lines.push(...out)); }, INTERVAL_MS);
  return { lines, stop: () => clearInterval(timer) };
}

function notifiedSessions(): Array<string | undefined> {
  return (tryReadPipelineJournal(ws) ?? [])
    .filter((entry) => entry.type === 'release.accepted')
    .map((entry) => (entry.data?.receipt as { notifiedSession?: string }).notifiedSession);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T12:00:00.000Z'));
  __resetReleaseReconcileForTests();
  ws = mkdtempSync(join(tmpdir(), 'release-reconcile-'));
  tagged = new Set();
  planItems = [item('bump', { releasePrereqs: [ANNOTATED, LIGHTWEIGHT] }), item('docs', { status: 'completed' })];
  agent = {
    id: AGENT, issueId: ISSUE, workspace: ws, role: 'work', status: 'running', model: 'claude',
    startedAt: '2026-12-21T10:00:00.000Z',
  } as AgentState;
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(ws, { recursive: true, force: true });
});

describe('reconcileReleaseWaits', () => {
  it('annotated and lightweight tags resume once across restart', async () => {
    const messageAgent = vi.fn(async () => ({ delivered: true, queuedToMail: false }));
    const first = cadence(makeDeps({ messageAgent }));

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(messageAgent).not.toHaveBeenCalled();

    // Both tags appear between two passes.
    tagged.add('library');
    tagged.add('tools');
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(messageAgent).toHaveBeenCalledTimes(1);
    const [target, text, caller] = messageAgent.mock.calls[0] as unknown as [string, string, string];
    expect(target).toBe(AGENT);
    expect(caller).toBe('release-reconcile');
    expect(text).toContain(`pan task claim ${ISSUE} bump`);
    expect(text).toContain(`tag \`v2.4.0\` (from LIB-7): tag object \`${'a'.repeat(40)}\`, commit \`${'c'.repeat(40)}\``);
    expect(text).toContain(`tag \`v1.0.0\` (from TOOL-3): tag object \`${'d'.repeat(40)}\`, commit \`${'d'.repeat(40)}\``);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(messageAgent).toHaveBeenCalledTimes(1);
    first.stop();

    // A restart forgets every in-memory record; the journal still names the notified session.
    __resetReleaseReconcileForTests();
    const second = cadence(makeDeps({ messageAgent }));
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    second.stop();
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(notifiedSessions()).toEqual([undefined, releaseSessionIdentity(agent)]);
    const receipt = readPinnedReceipt(ISSUE, taskReceiptKey(doc(), planItems[0]!), { workspacePath: () => ws });
    expect(receipt?.itemId).toBe('bump');
  });

  it('resumes an interrupted session once with the verified release, across restart', async () => {
    agent.status = 'stopped';
    tagged.add('library');
    tagged.add('tools');
    const resumeAgent = vi.fn(async () => {
      agent.status = 'running';
      agent.lastResumeAt = new Date().toISOString();
      return { success: true, messageDelivered: true };
    });
    const messageAgent = vi.fn(async () => ({ delivered: true, queuedToMail: false }));
    let live: 'alive' | 'dead' = 'dead';
    const deps = () => makeDeps({ resumeAgent, messageAgent, liveness: async () => live });
    const first = cadence(deps());
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    expect((resumeAgent.mock.calls[0] as unknown as [string, string])[1]).toContain('v2.4.0');
    live = 'alive';
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    first.stop();

    __resetReleaseReconcileForTests();
    const second = cadence(deps());
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
    second.stop();
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    // The receipt names the resumed session, so the alive session gets no second message.
    expect(messageAgent).not.toHaveBeenCalled();
    expect(notifiedSessions().at(-1)).toBe(releaseSessionIdentity(agent));
  });

  it('follows a resume whose release text did not land with one message to the resumed session', async () => {
    agent.status = 'stopped';
    tagged.add('library');
    tagged.add('tools');
    const resumeAgent = vi.fn(async () => {
      agent.status = 'running';
      agent.lastResumeAt = new Date().toISOString();
      return { success: true, messageDelivered: false };
    });
    const messageAgent = vi.fn(async () => ({ delivered: true, queuedToMail: false }));
    let live: 'alive' | 'dead' = 'dead';
    const deps = makeDeps({ resumeAgent, messageAgent, liveness: async () => live });
    expect(await reconcileReleaseWaits(deps)).toEqual([expect.stringContaining('did not land, so it follows as a message')]);
    live = 'alive';
    await reconcileReleaseWaits(deps);
    await reconcileReleaseWaits(deps);
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(notifiedSessions().at(-1)).toBe(releaseSessionIdentity(agent));
  });

  it('tries a failed resume only once, even after a restart', async () => {
    agent.status = 'stopped';
    tagged.add('library');
    tagged.add('tools');
    const resumeAgent = vi.fn(async () => ({ success: false, error: 'no session to resume' }));
    const deps = makeDeps({ resumeAgent, liveness: async () => 'dead' });
    expect(await reconcileReleaseWaits(deps)).toEqual([expect.stringContaining('failed (no session to resume); not retried')]);
    await reconcileReleaseWaits(deps);
    __resetReleaseReconcileForTests();
    await reconcileReleaseWaits(deps);
    expect(resumeAgent).toHaveBeenCalledTimes(1);
  });

  it('leaves a dead running row to the crashed-agent resume routine', async () => {
    tagged.add('library');
    tagged.add('tools');
    const deps = makeDeps({ liveness: async () => 'dead' });
    await reconcileReleaseWaits(deps);
    expect(deps.resumeAgent).not.toHaveBeenCalled();
    expect(deps.messageAgent).not.toHaveBeenCalled();
  });

  describe('an operator-stopped session gets no delivery and no resume', () => {
    beforeEach(() => {
      tagged.add('library');
      tagged.add('tools');
    });

    it('when the operator stop flag is set', async () => {
      agent.status = 'stopped';
      agent.stoppedByUser = true;
      const deps = makeDeps({ liveness: async () => 'dead' });
      const lines = await reconcileReleaseWaits(deps);
      expect(deps.messageAgent).not.toHaveBeenCalled();
      expect(deps.resumeAgent).not.toHaveBeenCalled();
      expect(lines).toEqual([expect.stringContaining('stopped by the operator')]);
      expect(notifiedSessions()).toEqual([]);
    });

    it('when the stop is recorded only as an event and state.json still says running', async () => {
      for (const live of ['alive', 'dead'] as const) {
        const deps = makeDeps({ liveness: async () => live, hasRecordedStop: () => true });
        await reconcileReleaseWaits(deps);
        expect(deps.messageAgent).not.toHaveBeenCalled();
        expect(deps.resumeAgent).not.toHaveBeenCalled();
      }
    });

    it('without a remote read, and logs the hold once rather than every pass', async () => {
      agent.status = 'stopped';
      agent.stoppedByUser = true;
      const deps = makeDeps({ liveness: async () => 'dead' });
      const lines = [...await reconcileReleaseWaits(deps), ...await reconcileReleaseWaits(deps), ...await reconcileReleaseWaits(deps)];
      expect(lines).toHaveLength(1);
      expect(deps.readEvidence).not.toHaveBeenCalled();
    });

    it('when the operator paused it', async () => {
      agent.paused = true;
      agent.pausedBy = 'operator';
      const deps = makeDeps();
      await reconcileReleaseWaits(deps);
      expect(deps.messageAgent).not.toHaveBeenCalled();
      expect(deps.resumeAgent).not.toHaveBeenCalled();
    });
  });

  it('a claim acknowledges consumption: a claimed or re-planned task gets no delivery', async () => {
    tagged.add('library');
    tagged.add('tools');
    // Claimed between the read and the lock: the plan re-read under the lock shows it in progress.
    let reads = 0;
    const claimed = makeDeps({
      readPlan: () => (reads++ === 0 ? doc() : doc([item('bump', { status: 'in_progress', releasePrereqs: [ANNOTATED, LIGHTWEIGHT] })])),
    });
    expect(await reconcileReleaseWaits(claimed)).toEqual([expect.stringContaining('claimed or re-planned')]);
    expect(claimed.messageAgent).not.toHaveBeenCalled();

    // Re-planned: the revision changes under the lock.
    reads = 0;
    const replanned = makeDeps({
      readPlan: () => (reads++ === 0 ? doc() : doc([...planItems, item('extra')])),
    });
    await reconcileReleaseWaits(replanned);
    expect(replanned.messageAgent).not.toHaveBeenCalled();
  });

  it('waits for a busy session to go idle, and retries a failed delivery', async () => {
    tagged.add('library');
    tagged.add('tools');
    let idle = false;
    const messageAgent = vi.fn()
      .mockResolvedValueOnce({ delivered: false, queuedToMail: false, reason: 'pane busy' })
      .mockResolvedValue({ delivered: false, queuedToMail: true });
    const deps = makeDeps({ isIdle: () => idle, messageAgent });
    await reconcileReleaseWaits(deps);
    expect(messageAgent).not.toHaveBeenCalled();
    idle = true;
    expect(await reconcileReleaseWaits(deps)).toEqual([expect.stringContaining('failed (pane busy)')]);
    expect(await reconcileReleaseWaits(deps)).toEqual([expect.stringContaining('queued the verified release')]);
    await reconcileReleaseWaits(deps);
    expect(messageAgent).toHaveBeenCalledTimes(2);
  });

  it('reads each distinct triple once, at most four at a time', async () => {
    const prereqs = Array.from({ length: 6 }, (_, i): ReleasePrereq => ({ project: `p${i}`, issue: `P${i}-1`, tag: 'v1.0.0' }));
    planItems = [item('a', { releasePrereqs: prereqs.slice(0, 4) }), item('b', { releasePrereqs: prereqs.slice(2) })];
    const held: Array<() => void> = [];
    const readEvidence = vi.fn((prereq: ReleasePrereq) =>
      new Promise<ReleaseEvidenceResult>((resolve) => { held.push(() => resolve(WAITING(prereq))); }));
    const pass = reconcileReleaseWaits(makeDeps({ readEvidence }));
    await vi.advanceTimersByTimeAsync(0);
    expect(readEvidence).toHaveBeenCalledTimes(4);
    held.splice(0, 2).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(0);
    expect(readEvidence).toHaveBeenCalledTimes(6);
    held.splice(0).forEach((release) => release());
    expect(await pass).toEqual([]);
    expect(readEvidence.mock.calls.map(([prereq]) => prereq.project).sort()).toEqual(prereqs.map((p) => p.project));
  });

  it('times a read out after 15 seconds and never overlaps passes', async () => {
    planItems = [item('bump', { releasePrereqs: [ANNOTATED] })];
    const readEvidence = vi.fn(() => new Promise<ReleaseEvidenceResult>(() => {}));
    const deps = makeDeps({ readEvidence });
    const pass = reconcileReleaseWaits(deps);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await reconcileReleaseWaits(deps)).toEqual([expect.stringContaining('previous pass is still running')]);
    await vi.advanceTimersByTimeAsync(RELEASE_READ_TIMEOUT_MS);
    expect(await pass).toEqual([]);
    expect(deps.messageAgent).not.toHaveBeenCalled();
    expect(readEvidence).toHaveBeenCalledTimes(1);
  });

  it('a moved tag delivers nothing', async () => {
    tagged.add('library');
    tagged.add('tools');
    const key = taskReceiptKey(doc(), planItems[0]!);
    pinReleaseReceipt(ISSUE, {
      version: 1, issue: ISSUE, itemId: 'bump', revision: key.revision,
      evidence: [{ ...EVIDENCE.library, object: 'f'.repeat(40) }, EVIDENCE.tools],
    }, {}, { workspacePath: () => ws });
    const deps = makeDeps();
    await reconcileReleaseWaits(deps);
    expect(deps.messageAgent).not.toHaveBeenCalled();
  });
});

describe('reconcileReleaseWaits with the production deps', () => {
  let home: ReturnType<typeof setupOverdeckTestDb>;

  beforeEach(() => {
    home = setupOverdeckTestDb();
    execFileSync('git', ['init', '-q'], { cwd: ws });
    saveOverdeckAgentStateSync(agent);
    mocks.plan = doc();
    mocks.isAlive.mockResolvedValue({ alive: true, paneAlive: true });
    mocks.isSessionAtTurnBoundary.mockImplementation(() => { throw new Error('no runtime snapshot in this process'); });
    mocks.isIdle.mockReturnValue(true);
    mocks.readReleaseEvidence.mockReset().mockImplementation(async (prereq: ReleasePrereq) => readFor(prereq));
    mocks.messageAgent.mockReset().mockResolvedValue({ delivered: true, queuedToMail: false });
    mocks.resumeAgent.mockReset();
  });

  afterEach(() => {
    teardownOverdeckTestDb(home);
  });

  it('delivers once through the real lock, receipt, gate and budget reads', async () => {
    await reconcileReleaseWaits(undefined, [agent]);
    expect(mocks.messageAgent).not.toHaveBeenCalled();
    tagged.add('library');
    tagged.add('tools');
    const lines = await reconcileReleaseWaits(undefined, [agent]);
    expect(lines).toEqual([`reconcileReleaseWaits: delivered the verified release for ${ISSUE} bump to ${AGENT}`]);
    expect(mocks.messageAgent).toHaveBeenCalledWith(AGENT, expect.stringContaining('v2.4.0'), 'release-reconcile');
    await reconcileReleaseWaits(undefined, [agent]);
    expect(mocks.messageAgent).toHaveBeenCalledTimes(1);
    expect(mocks.resumeAgent).not.toHaveBeenCalled();
  });

  it('reads nothing when no work agent waits on a release', async () => {
    mocks.plan = doc([item('docs')]);
    expect(await reconcileReleaseWaits(undefined, [agent])).toEqual([]);
    expect(mocks.readReleaseEvidence).not.toHaveBeenCalled();
  });
});

describe('checkStuckWorkAgents with release waits', () => {
  beforeEach(() => {
    __resetStuckWorkAgentCooldownForTests();
    mocks.listAgentStates.mockReturnValue([agent]);
    mocks.liveAgentInventory.mockResolvedValue({ backend: 'tmux', panes: [{ agentId: AGENT, state: 'idle' }] });
    mocks.isIdle.mockReturnValue(true);
    mocks.countUnpushedCommits.mockResolvedValue(2);
    mocks.deliverAgentMessage.mockClear();
  });

  it('sends no stuck nudge after 20 idle minutes when every remaining task waits on a release', async () => {
    // bump waits directly; wire waits through bump; docs is done.
    mocks.plan = {
      ...doc([item('bump', { releasePrereqs: [ANNOTATED] }), item('wire'), item('docs', { status: 'completed' })]),
    };
    (mocks.plan as XBriefDocument).plan.edges = [{ from: 'bump', to: 'wire', type: 'blocks' }];
    expect(await checkStuckWorkAgents(Date.now() + 20 * 60_000)).toEqual([]);
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  it('still nudges when a remaining task does not wait', async () => {
    mocks.plan = doc([item('bump', { releasePrereqs: [ANNOTATED] }), item('wire')]);
    expect(await checkStuckWorkAgents(Date.now() + 20 * 60_000)).toHaveLength(1);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
  });
});
