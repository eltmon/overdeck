import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';

// ── Mocks ─────────────────────────────────────────────────────────────────────
const tmux = vi.hoisted(() => ({
  liveSessions: new Set<string>(),
}));
const filesystem = vi.hoisted(() => ({
  existingPaths: new Set<string>(),
}));
const spawn = vi.hoisted(() => ({
  workAgent: vi.fn(),
}));
vi.mock('fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs')>(),
  existsSync: (path: string) => filesystem.existingPaths.has(String(path)),
}));
vi.mock('../../tmux.js', () => ({
  listSessionNames: () => Effect.succeed([...tmux.liveSessions]),
}));

// PAN-3849: feedback routing reads liveness from the single oracle — map the
// fixture's liveSessions set to the same verdicts the old mock produced.
vi.mock('../../agents/liveness.js', () => ({
  isAlive: (name: string) => Promise.resolve(
    tmux.liveSessions.has(name)
      ? { alive: true, paneAlive: true }
      : { alive: false, reason: 'no-session' },
  ),
  // Mirrors the real isConfirmedDead: only a confirmed absence is death.
  isConfirmedDead: (verdict: { alive: boolean; reason?: string }) =>
    !verdict.alive && verdict.reason !== 'runtime-indeterminate',
}));

vi.mock('../../projects.js', () => ({
  resolveProjectFromIssueSync: vi.fn(() => ({ projectKey: 'test', projectPath: '/repo' })),
  getProjectSync: vi.fn(() => null),
  // PAN-3917: resolvePlanHome() asks projects.ts which repo owns `.pan/`.
  findProjectByPath: vi.fn(() => null),
  resolveInfraRepo: (_project: unknown, checkoutRoot: string) => ({ repoPath: checkoutRoot }),
}));

const agentState = vi.hoisted(() => ({
  states: new Map<string, Record<string, unknown>>(),
  clearPaused: vi.fn(),
  clearTroubled: vi.fn(),
  /** Runs after each state read: lets a test change the pause under the ladder. */
  afterRead: undefined as undefined | ((id: string) => void),
}));
const swarm = vi.hoisted(() => ({
  slots: [] as Array<{ itemId: string; slotIndex: number; agentId?: string }>,
}));
// PAN-8472: the resolver must not depend on how much memory this machine has free.
const memory = vi.hoisted(() => ({ allows: vi.fn() }));
vi.mock('../start-memory.js', () => ({ memoryAllowsStart: memory.allows }));
vi.mock('../feedback-commit-author.js', () => ({ findCommitAuthorConversation: async () => null }));
vi.mock('../deacon-swarm-record.js', () => ({
  readSwarmSlotAssignments: () => swarm.slots,
}));
vi.mock('../../agents/agent-state.js', () => ({
  getAgentState: (id: string) => {
    const state = agentState.states.get(id) ?? null;
    agentState.afterRead?.(id);
    return state;
  },
  // Compare-and-clear, like the real one: the predicate sees the state read inside the clear.
  clearAgentPausedSync: (id: string, onlyIf?: (state: Record<string, unknown>) => boolean) => {
    const state = agentState.states.get(id);
    if (!state) return false;
    if (onlyIf && !onlyIf(state)) return false;
    agentState.clearPaused(id);
    agentState.states.set(id, { ...state, paused: false, pausedReason: undefined });
    return true;
  },
  clearAgentTroubled: (id: string) => Effect.sync(() => { agentState.clearTroubled(id); return null; }),
}));

const resume = vi.hoisted(() => ({
  resumeAgent: vi.fn(),
}));
vi.mock('../../agents/resume.js', () => ({
  resumeAgent: resume.resumeAgent,
}));
vi.mock('../work-agent-start.js', () => ({
  spawnWorkAgentThroughAgentsEndpoint: spawn.workAgent,
}));

// PAN-3917: surfaceIssueFeedbackNeedsYou announces on the activity stream —
// there is no stuck flag and no verdict to restore.
// PAN-6687: the settled portable emit is the primary path; emitActivityEntry
// is the fallback used only when that emit reports 'failed'.
const activity = vi.hoisted(() => ({
  emitActivityEntry: vi.fn(),
  emitActivityEntryOncePortable: vi.fn(async () => 'appended' as const),
}));
vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: activity.emitActivityEntry,
  emitActivityEntryOncePortable: activity.emitActivityEntryOncePortable,
}));

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveIssueFeedbackTarget, surfaceIssueFeedbackNeedsYou } from '../feedback-target.js';
import { resolveProjectFromIssueSync } from '../../projects.js';
import { VERDICT_REPORT_FILENAMES } from '../review-verdict-report.js';

// ── Tests ─────────────────────────────────────────────────────────────────────
describe('resolveIssueFeedbackTarget — resurrection-first delivery (PAN-2209 + PAN-2461)', () => {
  const AGENT = 'agent-pan-9999';

  beforeEach(() => {
    vi.clearAllMocks();
    tmux.liveSessions.clear();
    filesystem.existingPaths.clear();
    agentState.states.clear();
    agentState.afterRead = undefined;
    swarm.slots = [];
    memory.allows.mockResolvedValue({ allows: true, detail: 'band ok' });
    // Default: a successful resume brings the session up.
    resume.resumeAgent.mockImplementation(async (id: string) => {
      tmux.liveSessions.add(id);
      return { success: true };
    });
    spawn.workAgent.mockImplementation(async (issueId: string) => {
      const agentId = `agent-${issueId.toLowerCase()}`;
      tmux.liveSessions.add(agentId);
      return { spawned: true, agentId };
    });
  });

  it('returns the live whole-issue agent without any resurrection', async () => {
    tmux.liveSessions.add(AGENT);

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(target).toEqual({ agentId: AGENT });
    expect(resume.resumeAgent).not.toHaveBeenCalled();
  });

  it('resurrects a plain STOPPED work agent instead of parking needs-you (PAN-2209)', async () => {
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped' });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(resume.resumeAgent).toHaveBeenCalledWith(AGENT);
    expect(target).toEqual({ agentId: AGENT });
  });

  it('unpauses + resumes a pipeline needs-you paused agent (PAN-2461)', async () => {
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true, pausedReason: 'needs-you: verification failed 3x',
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(agentState.clearPaused).toHaveBeenCalledWith(AGENT);
    expect(target).toEqual({ agentId: AGENT });
  });

  it('unpauses + resumes a governor/scheduler-yielded agent', async () => {
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true, pausedReason: 'yielded', yieldedByScheduler: true,
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(agentState.clearPaused).toHaveBeenCalledWith(AGENT);
    expect(target).toEqual({ agentId: AGENT });
  });

  it('NEVER overrides an operator pause — parks needs-you instead', async () => {
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true, pausedReason: 'operator investigating flaky build',
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(agentState.clearPaused).not.toHaveBeenCalled();
    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(target).toMatchObject({ needsYou: true, reason: expect.stringMatching(/^No live feedback target for PAN-9999.* agent-pan-9999 is paused: check why, then run pan unpause PAN-9999\.$/) });
  });

  it('holds an operator pause that a later machine pause re-labelled with a needs-you reason (PAN-3911)', async () => {
    // `pan pause`, then a verification-stuck escalation writes its reason over
    // it. The pause is still the operator's: the same test getIssuePause uses.
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true, pausedBy: 'operator',
      pausedReason: 'needs-you: verification failed 3x',
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(agentState.clearPaused).not.toHaveBeenCalled();
    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(target).toMatchObject({ needsYou: true });
  });

  it('keeps a pipeline pause the caller names, read at resurrection time (CodeRabbit on #4039)', async () => {
    // The verification door read "not stuck" before a concurrent escalation
    // paused the agent; the pause it finds when resurrecting is the stuck one.
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true,
      pausedReason: 'needs-you: verification stuck after 3/3 attempts (test)',
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999', {
      keepPause: (reason) => reason.startsWith('needs-you: verification stuck'),
    });

    expect(agentState.clearPaused).not.toHaveBeenCalled();
    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(spawn.workAgent).not.toHaveBeenCalled();
    expect(target).toMatchObject({ needsYou: true });
  });

  it('revives no swarm slot once keepPause holds the whole-issue agent', async () => {
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true,
      pausedReason: 'needs-you: verification stuck after 3/3 attempts (test)',
    });
    const SLOT = 'agent-pan-9999-slot-1';
    swarm.slots = [{ itemId: 'item-1', slotIndex: 1, agentId: SLOT }];
    agentState.states.set(SLOT, { id: SLOT, status: 'stopped' });

    const target = await resolveIssueFeedbackTarget('PAN-9999', {
      keepPause: (reason) => reason.startsWith('needs-you: verification stuck'),
    });

    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(target).toMatchObject({ needsYou: true });
  });

  it('control: a slot is still revived when the whole-issue agent cannot be', async () => {
    const SLOT = 'agent-pan-9999-slot-1';
    swarm.slots = [{ itemId: 'item-1', slotIndex: 1, agentId: SLOT }];
    agentState.states.set(SLOT, { id: SLOT, status: 'stopped' });
    resume.resumeAgent.mockImplementation(async (id: string) => {
      if (id !== SLOT) return { success: false, error: 'no session' };
      tmux.liveSessions.add(id);
      return { success: true };
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999', {
      keepPause: (reason) => reason.startsWith('needs-you: verification stuck'),
    });

    expect(target).toEqual({ agentId: SLOT });
  });

  it('compare-and-clear: a pause that turns into a kept one before the clear is not lifted', async () => {
    // Another process escalates between the ladder's read and its clear.
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true, pausedReason: 'needs-you: verification failed 3x',
    });
    agentState.afterRead = (id) => {
      if (id !== AGENT) return;
      agentState.afterRead = undefined;
      agentState.states.set(AGENT, {
        id: AGENT, status: 'stopped', paused: true,
        pausedReason: 'needs-you: verification stuck after 3/3 attempts (test)',
      });
    };

    const target = await resolveIssueFeedbackTarget('PAN-9999', {
      keepPause: (reason) => reason.startsWith('needs-you: verification stuck'),
    });

    expect(agentState.clearPaused).not.toHaveBeenCalled();
    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(agentState.states.get(AGENT)).toMatchObject({ paused: true });
    expect(target).toMatchObject({ needsYou: true });
  });

  it('still lifts a pipeline pause that keepPause does not name', async () => {
    agentState.states.set(AGENT, {
      id: AGENT, status: 'stopped', paused: true, pausedReason: 'needs-you: verification failed 3x',
    });

    const target = await resolveIssueFeedbackTarget('PAN-9999', {
      keepPause: (reason) => reason.startsWith('needs-you: verification stuck'),
    });

    expect(agentState.clearPaused).toHaveBeenCalledWith(AGENT);
    expect(target).toEqual({ agentId: AGENT });
  });

  it('clears a troubled gate for one resurrection attempt', async () => {
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped', troubled: true, consecutiveFailures: 3 });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(agentState.clearTroubled).toHaveBeenCalledWith(AGENT);
    expect(target).toEqual({ agentId: AGENT });
  });

  it('starts a missing registry agent when its workspace continue state is healthy', async () => {
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999');
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999/.overdeck');
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999/.overdeck/continue.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(spawn.workAgent).toHaveBeenCalledWith('PAN-9999', undefined, false, 'resume-agent');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('agent registry row is missing'));
    expect(target).toEqual({ agentId: AGENT });
    warn.mockRestore();
  });

  it('parks needs-you only after resume and start both fail', async () => {
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped' });
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999');
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999/.overdeck');
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999/.overdeck/continue.json');
    resume.resumeAgent.mockResolvedValue({ success: false, error: 'resume failed' });
    spawn.workAgent.mockResolvedValue({ spawned: false, error: 'start failed' });

    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(resume.resumeAgent).toHaveBeenCalledWith(AGENT);
    expect(spawn.workAgent).toHaveBeenCalledWith('PAN-9999', undefined, false, 'resume-agent');
    expect(target).toMatchObject({ needsYou: true });
    expect((target as { reason: string }).reason).toContain('resurrection');
  });

  it('parks needs-you when no agent state or continue state exists', async () => {
    const target = await resolveIssueFeedbackTarget('PAN-9999');

    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(spawn.workAgent).not.toHaveBeenCalled();
    expect(target).toMatchObject({ needsYou: true });
  });
});

describe('resolveIssueFeedbackTarget — too little memory to start an agent (PAN-8472)', () => {
  const AGENT = 'agent-pan-9999';
  const short = () => memory.allows.mockResolvedValue({ allows: false, detail: 'band soft, 512 MiB available' });
  const healthyWorkspace = () => {
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999');
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999/.overdeck');
    filesystem.existingPaths.add('/repo/workspaces/feature-pan-9999/.overdeck/continue.json');
  };

  beforeEach(() => {
    vi.clearAllMocks();
    tmux.liveSessions.clear();
    filesystem.existingPaths.clear();
    agentState.states.clear();
    agentState.afterRead = undefined;
    swarm.slots = [];
    memory.allows.mockResolvedValue({ allows: true, detail: 'band ok' });
  });

  it('answers waitsForMemory for a stopped work agent, and neither resumes nor starts it', async () => {
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped' });
    healthyWorkspace();
    short();

    expect(await resolveIssueFeedbackTarget('PAN-9999')).toEqual({
      waitsForMemory: true,
      reason: 'Too little memory is free to start agent-pan-9999 for PAN-9999 (band soft, 512 MiB available)',
    });
    expect(resume.resumeAgent).not.toHaveBeenCalled();
    expect(spawn.workAgent).not.toHaveBeenCalled();
  });

  it('waits on the start path too, when the agent has no registry row', async () => {
    healthyWorkspace();
    short();

    expect(await resolveIssueFeedbackTarget('PAN-9999')).toMatchObject({ waitsForMemory: true });
    expect(spawn.workAgent).not.toHaveBeenCalled();
  });

  it.each([
    ['a pipeline pause', { paused: true, pausedReason: 'needs-you: verification failed 3x' }],
    ['a trouble mark', { troubled: true, consecutiveFailures: 3 }],
  ])('leaves %s in place while it waits', async (_label, mark) => {
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped', ...mark });
    short();

    expect(await resolveIssueFeedbackTarget('PAN-9999')).toMatchObject({ waitsForMemory: true });
    expect(agentState.states.get(AGENT)).toMatchObject(mark);
    expect(agentState.clearPaused).not.toHaveBeenCalled();
    expect(agentState.clearTroubled).not.toHaveBeenCalled();
  });

  it('returns a live agent whatever the memory reading', async () => {
    tmux.liveSessions.add(AGENT);
    short();

    expect(await resolveIssueFeedbackTarget('PAN-9999')).toEqual({ agentId: AGENT });
    expect(memory.allows).not.toHaveBeenCalled();
  });

  it('reports an operator pause as needs-you, not as waiting', async () => {
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped', paused: true, pausedBy: 'operator' });
    short();

    expect(await resolveIssueFeedbackTarget('PAN-9999')).toMatchObject({ needsYou: true });
  });

  it('asks about memory once, and tries no swarm slot while it waits', async () => {
    const SLOT = 'agent-pan-9999-slot-1';
    swarm.slots = [{ itemId: 'item-1', slotIndex: 1, agentId: SLOT }];
    agentState.states.set(AGENT, { id: AGENT, status: 'stopped' });
    agentState.states.set(SLOT, { id: SLOT, status: 'stopped' });
    short();

    expect(await resolveIssueFeedbackTarget('PAN-9999')).toMatchObject({ waitsForMemory: true });
    expect(memory.allows).toHaveBeenCalledOnce();
    expect(resume.resumeAgent).not.toHaveBeenCalled();
  });
});

describe('surfaceIssueFeedbackNeedsYou (PAN-3917: an announcement, not a flag)', () => {
  const ISSUE = 'PAN-9999';

  beforeEach(() => {
    vi.clearAllMocks();
    activity.emitActivityEntryOncePortable.mockImplementation(async () => 'appended' as const);
  });

  it('announces the reason and the issue on the activity stream', async () => {
    await surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target', { agentId: 'agent-pan-9999' });

    expect(activity.emitActivityEntryOncePortable).toHaveBeenCalledTimes(1);
    expect(activity.emitActivityEntryOncePortable).toHaveBeenCalledWith({
      id: expect.stringMatching(/^needs-you:PAN-9999:/),
      source: 'cloister',
      level: 'warn',
      audience: 'feed',
      needsYou: true,
      issueId: ISSUE,
      message: `${ISSUE} needs you: no live feedback target`,
      details: JSON.stringify({ agentId: 'agent-pan-9999' }),
    });
  });

  it('omits the details payload when there is nothing to attach', async () => {
    await surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target');

    expect(activity.emitActivityEntryOncePortable).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: ISSUE, details: undefined }),
    );
  });

  it('never throws when the announcement itself fails', async () => {
    activity.emitActivityEntryOncePortable.mockImplementationOnce(() => { throw new Error('feed unavailable'); });

    await expect(
      surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target', {}),
    ).resolves.toBeUndefined();
  });

  it('passes a caller-supplied id through as the idempotency key', async () => {
    await surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target', {}, { id: 'fixed-key' });

    expect(activity.emitActivityEntryOncePortable).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'fixed-key' }),
    );
  });

  it('gives two calls without an id two different ids', async () => {
    await surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target');
    await surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target');

    const [[first], [second]] = activity.emitActivityEntryOncePortable.mock.calls as [{ id: string }][];
    expect(first.id).not.toBe(second.id);
  });

  it('falls back to emitActivityEntry with the same entry and id when the portable emit fails', async () => {
    activity.emitActivityEntryOncePortable.mockImplementationOnce(async () => 'failed' as const);

    await surfaceIssueFeedbackNeedsYou(ISSUE, 'no live feedback target', {}, { id: 'fixed-key' });

    expect(activity.emitActivityEntry).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'fixed-key', issueId: ISSUE }),
    );
  });
});
