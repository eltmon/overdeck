import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../lib/agents.js', () => ({
  spawnRun: vi.fn().mockResolvedValue({ id: 'sequencer-overdeck', role: 'sequencer' }),
  determineModel: vi.fn().mockReturnValue('claude-opus-4-8'),
  getAgentState: vi.fn().mockReturnValue(null),
  getAgentRuntimeStateSync: vi.fn().mockReturnValue(null),
  stopAgent: vi.fn(),
}));

vi.mock('../../agents/liveness.js', () => ({
  isAlive: vi.fn().mockResolvedValue({ alive: false, reason: 'no-session' }),
  isConfirmedDead: (v: { alive: boolean; reason?: string }) => !v.alive && v.reason !== 'runtime-indeterminate',
  idleAgeMs: vi.fn().mockReturnValue(null),
}));

vi.mock('../../terminal-backends/launch.js', () => ({
  agentPaneExists: vi.fn().mockResolvedValue(false),
  closeAgentPane: vi.fn().mockResolvedValue(false),
}));

vi.mock('../backlog-input.js', async (importOriginal) => ({
  backlogOrderKey: (await importOriginal<typeof import('../backlog-input.js')>()).backlogOrderKey,
  normalizeBacklogIssues: vi.fn((raw) => raw),
  collectOpenBacklog: vi.fn().mockResolvedValue({
    manifest: [{ id: 'PAN-1', title: 'Test', labels: [], priority: 1, ageMs: 0, inPipeline: false, hasPrd: false, ready: false }],
    bodies: { count: 1, getBatch: () => [] },
    priorSequence: null,
  }),
}));

vi.mock('node:fs', () => ({ existsSync: vi.fn(), statSync: vi.fn() }));

// PAN-1999: a fake registry. PAN -> overdeck, MIN -> mind-your-now; every root
// is inside overdeck unless a test says otherwise; no root is a polyrepo.
vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  const keys: Record<string, string> = { PAN: 'overdeck', MIN: 'mind-your-now' };
  return {
    ...actual,
    findProjectByPath: () => null,
    listProjectsSync: () => Object.entries(keys).map(([prefix, key]) => ({ key, config: { name: key, path: `/srv/${key}`, issue_prefix: prefix } })),
    resolveProjectKeyForCwdAsync: vi.fn(async () => 'overdeck'),
    getProjectSync: vi.fn((key: string) => (Object.values(keys).includes(key) ? { name: key, path: `/srv/${key}` } : null)),
    resolveProjectFromIssueSync: vi.fn((ref: string) => {
      const key = keys[ref.split('-')[0]!.toUpperCase()];
      return key ? { projectKey: key, projectName: key, projectPath: `/srv/${key}` } : null;
    }),
  };
});

// PAN-7682: the lists that are not read to their end, and the tickets that are there.
const service = vi.hoisted(() => ({ reading: vi.fn(), issues: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', async () => {
  const { TicketReadProgress } = await import('../../../dashboard/server/services/tickets-being-read.js');
  return { getSharedIssueService: () => ({ getIssues: service.issues, ticketReads: new TicketReadProgress(service.reading) }) };
});

// #4169: the transcript turn-complete reader for panes Herdr does not track.
vi.mock('../../agents/warm-idle-reap.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/warm-idle-reap.js')>()),
  roleRunTurnFinished: vi.fn().mockResolvedValue(false),
}));

import { existsSync, statSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearFinishedSequencerRun,
  getSequencerRunStatus,
  getSequencerStartFailure,
  spawnSequencerAgent,
  EmptyBacklogError,
  TicketsNotReadError,
  LEGACY_SEQUENCER_AGENT_ID,
  SEQUENCER_START_STALL_MS,
} from '../sequencer-agent.js';
import { getProjectSync, resolveProjectKeyForCwdAsync } from '../../projects.js';
import { examinedManifestPathFor } from '../sequence-io.js';
import {
  spawnRun,
  determineModel,
  getAgentState,
  getAgentRuntimeStateSync,
} from '../../../lib/agents.js';
import { idleAgeMs, isAlive } from '../../agents/liveness.js';
import {
  FINISHED_IDLE_MIN_AGE_MS,
  FINISHED_REPROBE_DELAY_MS,
  roleRunTurnFinished,
} from '../../agents/warm-idle-reap.js';

const livePane = () => vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true });
const AGENT = 'sequencer-overdeck';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isAlive).mockResolvedValue({ alive: false, reason: 'no-session' });
  vi.mocked(idleAgeMs).mockReturnValue(null);
  vi.mocked(getAgentState).mockReset().mockReturnValue(null);
  service.reading.mockReset().mockReturnValue([]);
  service.issues.mockReset().mockReturnValue([]);
});

const STALE_WORK_MS = FINISHED_IDLE_MIN_AGE_MS + 1_000;

describe('spawnSequencerAgent', () => {
  it('honors the persistent pause before collecting or spawning background work', async () => {
    vi.mocked(getAgentState).mockReturnValueOnce({ paused: true } as never);
    const { collectOpenBacklog } = await import('../backlog-input.js');
    await expect(spawnSequencerAgent('incremental', { issues: [] })).rejects.toThrow('Sequencer is paused');
    expect(collectOpenBacklog).not.toHaveBeenCalled();
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('honors a pause applied while preparing a pass', async () => {
    let projectReads = 0;
    vi.mocked(getAgentState).mockImplementation(((id: string) =>
      id === AGENT && ++projectReads > 1 ? { paused: true } : null) as never);
    await expect(spawnSequencerAgent('review', { projectRoot: '/tmp/proj', issues: [] })).rejects.toThrow('Sequencer is paused');
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('resolves to creation pass when no sequence.md exists', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await spawnSequencerAgent('auto', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    expect(spawnRun).toHaveBeenCalledWith(
      AGENT,
      'sequencer',
      expect.objectContaining({ agentId: AGENT }),
    );
    const prompt = (spawnRun as ReturnType<typeof vi.fn>).mock.calls[0][2].prompt as string;
    expect(prompt).toContain('CREATION pass');
  });

  it('resolves to incremental pass when sequence.md exists', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    await spawnSequencerAgent('auto', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    const prompt = (spawnRun as ReturnType<typeof vi.fn>).mock.calls[0][2].prompt as string;
    expect(prompt).toContain('INCREMENTAL pass');
  });

  it('downgrades an explicit incremental pass to creation when no sequence.md exists', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await spawnSequencerAgent('incremental', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    const prompt = (spawnRun as ReturnType<typeof vi.fn>).mock.calls[0][2].prompt as string;
    expect(prompt).toContain('CREATION pass');
  });

  it('refuses to spawn when the backlog manifest is empty', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const { collectOpenBacklog } = await import('../backlog-input.js');
    (collectOpenBacklog as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      manifest: [],
      bodies: { count: 0, getBatch: () => [] },
      priorSequence: null,
    });
    await expect(
      spawnSequencerAgent('creation', { projectRoot: '/tmp/proj', projectKey: 'overdeck', issues: [] }),
    ).rejects.toBeInstanceOf(EmptyBacklogError);
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('accepts explicit review pass regardless of sequence.md state', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await spawnSequencerAgent('review', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    const prompt = (spawnRun as ReturnType<typeof vi.fn>).mock.calls[0][2].prompt as string;
    expect(prompt).toContain('REVIEW pass');
  });

  it('resolves model from roles.sequencer.model via determineModel', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await spawnSequencerAgent('creation', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    expect(determineModel).toHaveBeenCalledWith(expect.objectContaining({ role: 'sequencer', spawnKey: 'sequencer:overdeck' }));
  });

  it('spawns with allowHost=true and registerConversation=true', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await spawnSequencerAgent('creation', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    expect(spawnRun).toHaveBeenCalledWith(
      expect.any(String),
      'sequencer',
      expect.objectContaining({ allowHost: true, registerConversation: true }),
    );
  });

  it('prompt references the backlog manifest built from collectOpenBacklog', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await spawnSequencerAgent('creation', { projectRoot: '/tmp/proj', projectKey: 'overdeck' });
    const { collectOpenBacklog } = await import('../backlog-input.js');
    expect(collectOpenBacklog).toHaveBeenCalled();
    const prompt = (spawnRun as ReturnType<typeof vi.fn>).mock.calls[0][2].prompt as string;
    // PAN-1866: the backlog is written to .pan/backlog/manifest.json and the
    // prompt references it by count, rather than inlining issue IDs/titles.
    // PAN-1999: bodies come from bodies/<ID>.md files, never `gh issue view`.
    expect(prompt).toContain('Backlog manifest (1 open issue');
    expect(prompt).toContain('/tmp/proj/.pan/backlog/bodies/');
    expect(prompt).not.toContain('gh issue view');
  });

  it('passes provided issues to collectOpenBacklog instead of an empty array', async () => {
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const issues = [
      { id: '42', ref: 'PAN-42', title: 'Real Issue', description: 'body', state: 'open', labels: [], tracker: 'github', url: '' },
    ] as Parameters<typeof spawnSequencerAgent>[1]['issues'];
    await spawnSequencerAgent('creation', { projectRoot: '/tmp/proj', issues });
    const { collectOpenBacklog } = await import('../backlog-input.js');
    expect(collectOpenBacklog).toHaveBeenCalledWith(
      '/tmp/proj',
      issues,
    );
  });

  it('treats a live sequencer with fresh sequence.md as done', async () => {
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:00.000Z' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (statSync as ReturnType<typeof vi.fn>).mockReturnValue({ mtimeMs: new Date('2026-01-01T00:00:01.000Z').getTime() });

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({
      alive: true,
      running: false,
      done: true,
      doneReason: 'fresh-sequence',
    });
  });

  it('an operator edit to sequence.md during a pass does not mark it done — freshness comes from examined-manifest.json, not sequence.md (PAN-6394)', async () => {
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:00.000Z' });
    (existsSync as ReturnType<typeof vi.fn>).mockImplementation(() => true);
    (statSync as ReturnType<typeof vi.fn>).mockImplementation((p: string) => ({
      // writeSequenceMd skips recordExaminedManifest for every operatorEdit
      // call, so an operator correction mid-pass bumps only sequence.md's
      // mtime, never examined-manifest.json's — stale here, before startedAt.
      mtimeMs: String(p).endsWith('examined-manifest.json')
        ? new Date('2025-12-31T00:00:00.000Z').getTime()
        : new Date('2026-01-01T00:00:05.000Z').getTime(),
    }));

    const status = await getSequencerRunStatus('/tmp/proj', AGENT);
    expect(status.done).toBe(false);
    expect(status.doneReason).not.toBe('fresh-sequence');
  });

  it('treats a live sequencer with a fresh examined-manifest.json as done, even when sequence.md is older (its own real write)', async () => {
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:00.000Z' });
    (existsSync as ReturnType<typeof vi.fn>).mockImplementation(() => true);
    (statSync as ReturnType<typeof vi.fn>).mockImplementation((p: string) => ({
      mtimeMs: String(p).endsWith('examined-manifest.json')
        ? new Date('2026-01-01T00:00:05.000Z').getTime()
        : new Date('2025-12-31T00:00:00.000Z').getTime(),
    }));

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ done: true, doneReason: 'fresh-sequence' });
  });

  it('clears a finished lingering sequencer before a retry', async () => {
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:00.000Z' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (statSync as ReturnType<typeof vi.fn>).mockReturnValue({ mtimeMs: new Date('2026-01-01T00:00:01.000Z').getTime() });

    const stop = vi.fn().mockResolvedValue(undefined);

    await clearFinishedSequencerRun('/tmp/proj', { agentId: AGENT, stop });

    expect(stop).toHaveBeenCalledOnce();
  });

  it('does not clear an active sequencer pass', async () => {
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:01.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'active' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (statSync as ReturnType<typeof vi.fn>).mockReturnValue({ mtimeMs: new Date('2026-01-01T00:00:00.000Z').getTime() });

    const stop = vi.fn().mockResolvedValue(undefined);

    await clearFinishedSequencerRun('/tmp/proj', { agentId: AGENT, stop });

    expect(stop).not.toHaveBeenCalled();
  });

  // PAN-4172: the mirror's idle label is only a hint, judged by the same rule
  // as Herdr's (isFinishedRoleRun): a one-shot run with stale work activity.
  it('keeps a live sequencer running when the mirror reads idle but work activity is fresh', async () => {
    livePane();
    vi.mocked(idleAgeMs).mockReturnValue(5_000);
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'idle' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({
      alive: true,
      running: true,
      done: false,
      doneReason: null,
    });
  });

  it('treats a live sequencer the mirror reads idle, with stale work activity, as done without a fresh sequence file', async () => {
    livePane();
    vi.mocked(idleAgeMs).mockReturnValue(STALE_WORK_MS);
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'idle' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({
      alive: true,
      running: false,
      done: true,
      doneReason: 'idle',
    });
  });

  it('lets a Herdr unknown state win over an idle mirror', async () => {
    vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true, backendState: 'unknown' });
    vi.mocked(idleAgeMs).mockReturnValue(STALE_WORK_MS);
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'idle' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ running: true, done: false, doneReason: null });
  });

  it('treats a pane whose harness exited as present and done', async () => {
    vi.mocked(isAlive).mockResolvedValue({ alive: false, reason: 'pane-dead' });
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:01.000Z' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({
      alive: true,
      running: false,
      done: true,
      doneReason: 'pane-dead',
    });
  });

  // PAN-3923: the runtime mirror is in-process (empty after a dashboard
  // restart) and a failed pass writes no sequence, so the backend's own state
  // has to be able to say "finished".
  it('treats a Herdr pane idle at its prompt after delivery, with stale work activity, as done with no mirror or fresh file', async () => {
    vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true, backendState: 'idle' });
    vi.mocked(idleAgeMs).mockReturnValue(STALE_WORK_MS);
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({
      alive: true,
      running: false,
      done: true,
      doneReason: 'pane-finished',
    });
  });

  // #4169: a codex/kimi/pi/ACP pane reads `unknown` on Herdr; its transcript's
  // turn-complete marker stands in for the idle label.
  it('treats an unknown Herdr pane as done only when its transcript says the turn ended and work activity is stale', async () => {
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const run = { role: 'sequencer', status: 'running', harness: 'codex', startedAt: '2026-01-01T00:00:01.000Z' };
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue(run);
    vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true, backendState: 'unknown' });

    vi.mocked(idleAgeMs).mockReturnValue(STALE_WORK_MS);
    vi.mocked(roleRunTurnFinished).mockResolvedValueOnce(true);
    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ done: true, doneReason: 'pane-finished' });
    expect(roleRunTurnFinished).toHaveBeenCalledWith(AGENT, run);

    vi.mocked(roleRunTurnFinished).mockResolvedValueOnce(false);
    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ running: true, done: false, doneReason: null });

    vi.mocked(idleAgeMs).mockReturnValue(5_000);
    vi.mocked(roleRunTurnFinished).mockResolvedValueOnce(true);
    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ running: true, done: false, doneReason: null });
  });

  it('keeps a Herdr pane running while it works, before its prompt is delivered, or while its work activity is fresh', async () => {
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const cases = [
      ['working', 'running', STALE_WORK_MS],
      ['blocked', 'running', STALE_WORK_MS],
      ['idle', 'starting', STALE_WORK_MS],
      ['idle', 'running', 5_000],
      ['done', 'running', null],
    ] as const;
    for (const [backendState, status, idleAge] of cases) {
      vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true, backendState });
      vi.mocked(idleAgeMs).mockReturnValue(idleAge);
      (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status, startedAt: '2026-01-01T00:00:01.000Z' });
      expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ alive: true, running: true, done: false, doneReason: null });
    }
  });

  describe('clearing a Herdr pane that reads finished (two probes)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue(null);
      (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
      (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
      vi.mocked(idleAgeMs).mockReturnValue(STALE_WORK_MS);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops it only after a second probe a few seconds later still reads idle', async () => {
      vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true, backendState: 'idle' });
      const stop = vi.fn().mockResolvedValue(undefined);

      const pending = clearFinishedSequencerRun('/tmp/proj', { agentId: AGENT, stop });
      await vi.advanceTimersByTimeAsync(FINISHED_REPROBE_DELAY_MS - 1);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(isAlive).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenCalledOnce();
    });

    it('keeps it when the second probe reads working', async () => {
      vi.mocked(isAlive)
        .mockResolvedValueOnce({ alive: true, paneAlive: true, backendState: 'idle' })
        .mockResolvedValueOnce({ alive: true, paneAlive: true, backendState: 'working' });
      const stop = vi.fn().mockResolvedValue(undefined);

      const pending = clearFinishedSequencerRun('/tmp/proj', { agentId: AGENT, stop });
      await vi.advanceTimersByTimeAsync(FINISHED_REPROBE_DELAY_MS);
      const status = await pending;

      expect(status).toMatchObject({ done: false, running: true });
      expect(stop).not.toHaveBeenCalled();
    });
  });

  describe('clearing a pane the mirror reads idle (two probes)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      livePane();
      (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'idle' });
      (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
      (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ role: 'sequencer', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops it only after work activity is still stale on a second probe', async () => {
      vi.mocked(idleAgeMs).mockReturnValue(STALE_WORK_MS);
      const stop = vi.fn().mockResolvedValue(undefined);

      const pending = clearFinishedSequencerRun('/tmp/proj', { agentId: AGENT, stop });
      await vi.advanceTimersByTimeAsync(FINISHED_REPROBE_DELAY_MS - 1);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;

      expect(isAlive).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenCalledOnce();
    });

    it('keeps it when work activity is fresh on the second probe', async () => {
      vi.mocked(idleAgeMs).mockReturnValueOnce(STALE_WORK_MS).mockReturnValueOnce(5_000);
      const stop = vi.fn().mockResolvedValue(undefined);

      const pending = clearFinishedSequencerRun('/tmp/proj', { agentId: AGENT, stop });
      await vi.advanceTimersByTimeAsync(FINISHED_REPROBE_DELAY_MS);
      const status = await pending;

      expect(status).toMatchObject({ done: false, running: true });
      expect(stop).not.toHaveBeenCalled();
    });
  });

  it('reaps a finished lingering pass before spawning the next one', async () => {
    // The auto-trigger reaches spawnSequencerAgent directly (never the route),
    // so the reap has to live inside the spawn itself.
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:00.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'idle' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (statSync as ReturnType<typeof vi.fn>).mockReturnValue({ mtimeMs: new Date('2026-01-01T00:00:01.000Z').getTime() });

    const order: string[] = [];
    const stop = vi.fn(async () => { order.push('stop'); });
    vi.mocked(spawnRun).mockImplementationOnce(async () => { order.push('spawn'); return { id: AGENT, role: 'sequencer' } as never; });

    await spawnSequencerAgent('incremental', { projectRoot: '/tmp/proj', issues: [], stopFinishedRun: stop });

    expect(order).toEqual(['stop', 'spawn']);
  });

  it('refuses a second pass while the project\'s pass runs, without reaping it or writing a manifest (FR-6)', async () => {
    livePane();
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue({ startedAt: '2026-01-01T00:00:01.000Z' });
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue({ state: 'active' });
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (statSync as ReturnType<typeof vi.fn>).mockReturnValue({ mtimeMs: new Date('2026-01-01T00:00:00.000Z').getTime() });
    const dir = await mkdtemp(join(tmpdir(), 'seq-running-'));

    const stop = vi.fn().mockResolvedValue(undefined);
    await expect(
      spawnSequencerAgent('incremental', { projectRoot: dir, issues: [], stopFinishedRun: stop }),
    ).rejects.toThrow(/sequencer-overdeck is already running/);

    expect(stop).not.toHaveBeenCalled();
    expect(spawnRun).not.toHaveBeenCalled();
    await expect(readFile(join(dir, '.pan', 'backlog', 'manifest.json'), 'utf-8')).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  });
});

describe('a start that never reaches running (PAN-6982)', () => {
  const NOW_MS = Date.parse('2026-12-21T12:00:00.000Z');
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_MS));
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (getAgentRuntimeStateSync as ReturnType<typeof vi.fn>).mockReturnValue(null);
    vi.mocked(isAlive).mockResolvedValue({ alive: true, paneAlive: true, backendState: 'idle' });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const startedMinutesAgo = (minutes: number) =>
    ({ role: 'sequencer', status: 'starting', startedAt: new Date(NOW_MS - minutes * 60_000).toISOString() });

  it('reads a run stuck in starting past the stall limit, with no work activity, as a failed start', async () => {
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue(startedMinutesAgo(SEQUENCER_START_STALL_MS / 60_000 + 1));
    vi.mocked(idleAgeMs).mockReturnValue(null);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ running: false, done: true, doneReason: 'start-stalled' });
  });

  it('keeps a recent start running', async () => {
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue(startedMinutesAgo(2));
    vi.mocked(idleAgeMs).mockReturnValue(null);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ running: true, done: false, doneReason: null });
  });

  it('keeps an old start running while it shows recent work activity', async () => {
    (getAgentState as ReturnType<typeof vi.fn>).mockReturnValue(startedMinutesAgo(60));
    vi.mocked(idleAgeMs).mockReturnValue(30_000);

    expect(await getSequencerRunStatus('/tmp/proj', AGENT)).toMatchObject({ running: true, done: false });
  });

  it('reaps a stalled start and spawns the retry', async () => {
    (getAgentState as ReturnType<typeof vi.fn>).mockImplementation(((id: string) =>
      id === AGENT ? startedMinutesAgo(33 * 60) : null) as never);
    vi.mocked(idleAgeMs).mockReturnValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const order: string[] = [];
    const stop = vi.fn(async () => { order.push('stop'); });
    vi.mocked(spawnRun).mockImplementationOnce(async () => { order.push('spawn'); return { id: AGENT, role: 'sequencer' } as never; });

    await spawnSequencerAgent('incremental', { projectRoot: '/tmp/proj', issues: [], stopFinishedRun: stop });

    expect(order).toEqual(['stop', 'spawn']);
    expect(warn.mock.calls.flat().join(' ')).toContain("never left 'starting'");
    warn.mockRestore();
  });
});

describe('getSequencerStartFailure (PAN-6982)', () => {
  const FAILED_AT = '2026-12-20T04:52:00.000Z';
  const failed = { role: 'sequencer', status: 'stopped', lastFailureAt: FAILED_AT, lastFailureReason: 'launch abandoned: its harness never took a turn' };
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pan-6982-seq-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const submitAt = async (iso: string) => {
    const path = examinedManifestPathFor(root);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, '[]');
    await utimes(path, new Date(iso), new Date(iso));
  };

  it('reports the recorded reason of a stopped run when no pass has submitted since', async () => {
    vi.mocked(getAgentState).mockReturnValue(failed as never);
    await submitAt('2026-12-20T04:05:00.000Z');

    expect(await getSequencerStartFailure(root, AGENT)).toEqual({ reason: failed.lastFailureReason, at: FAILED_AT });
  });

  it('reports nothing once a later pass submitted, while a pass runs, or with no recorded failure', async () => {
    vi.mocked(getAgentState).mockReturnValue(failed as never);
    await submitAt('2026-12-20T05:30:00.000Z');
    expect(await getSequencerStartFailure(root, AGENT)).toBeNull();

    vi.mocked(getAgentState).mockReturnValue({ ...failed, status: 'starting' } as never);
    expect(await getSequencerStartFailure(root, AGENT)).toBeNull();

    vi.mocked(getAgentState).mockReturnValue({ role: 'sequencer', status: 'stopped' } as never);
    expect(await getSequencerStartFailure(root, AGENT)).toBeNull();
  });
});

describe('one sequencer per project (PAN-1999)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'seq-project-'));
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('ranks only the project\'s own issues under sequencer-<projectKey>', async () => {
    const { collectOpenBacklog } = await import('../backlog-input.js');
    vi.mocked(collectOpenBacklog).mockImplementationOnce(async (_root, issues) => ({
      manifest: issues.map((i) => ({ id: i.ref, title: i.title, labels: [], ageMs: 0, inPipeline: false, hasPrd: false, ready: false, updatedAt: '' })),
      bodies: { count: issues.length, getBatch: () => [] },
      priorSequence: null,
    }));
    const issues = [
      { id: '1', ref: 'PAN-1', title: 'One', description: '', state: 'open', labels: [], tracker: 'github', url: '' },
      { id: '2', ref: 'MIN-2', title: 'Two', description: '', state: 'open', labels: [], tracker: 'linear', url: '' },
    ] as Parameters<typeof spawnSequencerAgent>[1]['issues'];

    await spawnSequencerAgent('creation', { projectKey: 'mind-your-now', projectRoot: dir, issues });

    expect(spawnRun).toHaveBeenCalledWith('sequencer-mind-your-now', 'sequencer', expect.objectContaining({ agentId: 'sequencer-mind-your-now', workspace: dir }));
    expect(determineModel).toHaveBeenCalledWith(expect.objectContaining({ spawnKey: 'sequencer:mind-your-now' }));
    const manifest = JSON.parse(await readFile(join(dir, '.pan', 'backlog', 'manifest.json'), 'utf-8')) as Array<{ id: string }>;
    expect(manifest.map((e) => e.id)).toEqual(['MIN-2']);
  });

  describe('while the tickets of a project are being read (PAN-7682)', () => {
    const PART = { repository: 'o/overdeck', prefix: 'PAN', read: 1_684, total: 3_000 };
    const manifest = () => join(dir, '.pan', 'backlog', 'manifest.json');
    beforeEach(async () => {
      await mkdir(join(dir, '.pan', 'backlog'), { recursive: true });
      await writeFile(manifest(), '["the last one"]', 'utf-8');
    });

    it.each([['its own', {}], ['given', { issues: [{ ref: 'PAN-1', title: 'One', labels: [] }] }]])('refuses a pass with %s issues, and leaves the manifest', async (_what, issues) => {
      service.reading.mockReturnValue([PART]);
      await expect(spawnSequencerAgent('creation', { projectKey: 'overdeck', projectRoot: dir, ...issues })).rejects.toBeInstanceOf(TicketsNotReadError);
      expect(spawnRun).not.toHaveBeenCalled();
      expect(await readFile(manifest(), 'utf-8')).toBe('["the last one"]');
    });

    it('starts the pass of another project, and its own when the list is complete', async () => {
      service.reading.mockReturnValue([PART]);
      await spawnSequencerAgent('creation', { projectKey: 'mind-your-now', projectRoot: dir });
      service.reading.mockReturnValue([]);
      await spawnSequencerAgent('creation', { projectKey: 'overdeck', projectRoot: dir });
      expect(vi.mocked(spawnRun).mock.calls.map(([id]) => id)).toEqual(['sequencer-mind-your-now', 'sequencer-overdeck']);
    });

    it.each([403, 404])('does not wait for a repository that GitHub answers with %i', async (status) => {
      const { GitHubIssueLists } = await import('../../../dashboard/server/services/github-issue-lists.js');
      const lists = new GitHubIssueLists({ rows: { list: () => null, save: () => undefined } as never, windowDays: () => 30, saveCursors: () => undefined, onRateLimit: () => undefined });
      const repository = { owner: 'o', repo: 'overdeck', issuePrefix: 'PAN' };
      service.reading.mockImplementation(() => lists.beingRead([repository]));
      const pass = () => spawnSequencerAgent('creation', { projectKey: 'overdeck', projectRoot: dir, issues: [{ ref: 'PAN-1', title: 'One', labels: [] }] });
      await expect(pass()).rejects.toBeInstanceOf(TicketsNotReadError);

      const refused = Object.assign(new Error('refused'), { status, response: { headers: {} } });
      const octokit = { issues: { listForRepo: {} }, paginate: async () => { throw refused; } };
      await expect(lists.read(octokit as never, repository)).rejects.toBe(refused);
      await pass();
      expect(spawnRun).toHaveBeenCalledTimes(1);
    });
  });

  it('writes a body file per manifest issue and the backlog .gitignore before spawning (WI-5)', async () => {
    const { collectOpenBacklog } = await import('../backlog-input.js');
    vi.mocked(collectOpenBacklog).mockResolvedValueOnce({
      manifest: [{ id: 'PAN-1', title: 'One', labels: [], ageMs: 0, inPipeline: false, hasPrd: false, ready: false, updatedAt: '' }],
      bodies: { count: 1, getBatch: (_i: number, size: number) => (size >= 1 ? [{ id: 'PAN-1', body: 'enveloped body' }] : []) },
      priorSequence: null,
    });

    await spawnSequencerAgent('creation', { projectRoot: dir, issues: [] });

    expect(await readFile(join(dir, '.pan', 'backlog', 'bodies', 'PAN-1.md'), 'utf-8')).toBe('enveloped body');
    expect(await readFile(join(dir, '.pan', 'backlog', '.gitignore'), 'utf-8')).toContain('bodies/');
  });

  it('resolves the project root from the registry when only a key is given', async () => {
    vi.mocked(getProjectSync).mockReturnValueOnce({ name: 'Mind Your Now', path: dir } as never);
    await spawnSequencerAgent('creation', { projectKey: 'mind-your-now', issues: [] });
    const { collectOpenBacklog } = await import('../backlog-input.js');
    expect(collectOpenBacklog).toHaveBeenCalledWith(dir, []);
    expect(spawnRun).toHaveBeenCalledWith('sequencer-mind-your-now', 'sequencer', expect.objectContaining({ workspace: dir }));
  });

  it('throws for a key that is not registered', async () => {
    await expect(spawnSequencerAgent('creation', { projectKey: 'nope', issues: [] })).rejects.toThrow('Project nope is not registered.');
  });

  it('throws when neither a key nor a registered root is given', async () => {
    vi.mocked(resolveProjectKeyForCwdAsync).mockResolvedValueOnce(null);
    await expect(spawnSequencerAgent('creation', { projectRoot: dir, issues: [] })).rejects.toThrow('is not inside a registered project');
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('getSequencerRunStatus probes the given agent id', async () => {
    await getSequencerRunStatus(dir, 'sequencer-a');
    expect(isAlive).toHaveBeenCalledWith('sequencer-a');
  });

  it('getSequencerRunStatus defaults to the root\'s project sequencer', async () => {
    await getSequencerRunStatus(dir);
    expect(isAlive).toHaveBeenCalledWith('sequencer-overdeck');
  });

  it('reaps a finished legacy sequencer-runner against its own recorded workspace', async () => {
    vi.mocked(getAgentState).mockImplementation(((id: string) =>
      id === LEGACY_SEQUENCER_AGENT_ID ? { workspace: '/legacy/root', startedAt: '2026-01-01T00:00:00.000Z' } : null) as never);

    await spawnSequencerAgent('creation', { projectRoot: dir, issues: [] });

    expect(isAlive).toHaveBeenCalledWith(LEGACY_SEQUENCER_AGENT_ID);
    expect(spawnRun).toHaveBeenCalledWith(AGENT, 'sequencer', expect.anything());
  });

  it('skips the legacy reap when the legacy run recorded no workspace', async () => {
    await spawnSequencerAgent('creation', { projectRoot: dir, issues: [] });
    expect(isAlive).not.toHaveBeenCalledWith(LEGACY_SEQUENCER_AGENT_ID);
  });
});

describe('spawnSequencerAgent skipWhenUnchanged (PAN-5357, PAN-7460)', () => {
  const MANIFEST = [{
    id: 'PAN-1', title: 'Test', labels: [], priority: 1, ageMs: 0,
    inPipeline: false, hasPrd: false, ready: false, updatedAt: '2026-06-19T00:00:00Z', isEpic: false,
  }];
  const PRIOR_SEQUENCE = {
    version: 1, project: 'overdeck', generatedAt: '2026-06-18T00:00:00Z', model: 'claude-opus-4-8',
    pass: 'creation' as const, openCount: 1,
    nodes: [{ issue: 'PAN-1', rank: 1, size: 'M' as const, importance: 'high' as const, score: 80, condition: 'ok' as const, dependsOn: [], why: 'Core.', gate: 'auto' as const, planning: 'auto' as const }],
    edges: [],
  };

  const ISSUE = {
    ref: 'PAN-1', title: 'Test', description: 'Body.', state: 'open', labels: ['bug'], priority: 3,
    updatedAt: '2026-06-19T00:00:00Z',
  };
  const SECOND = { ...ISSUE, ref: 'PAN-2', title: 'Second' };

  let dir: string;
  const scratch = (name: string) => join(dir, '.pan', 'backlog', name);
  const collects = async (manifest: typeof MANIFEST) => {
    const { collectOpenBacklog } = await import('../backlog-input.js');
    (collectOpenBacklog as ReturnType<typeof vi.fn>).mockResolvedValue({
      manifest,
      bodies: { count: 1, getBatch: () => [] },
      priorSequence: PRIOR_SEQUENCE,
    });
  };
  const automaticPass = (issues: Array<Record<string, unknown>>) =>
    spawnSequencerAgent('incremental', { projectRoot: dir, skipWhenUnchanged: true, issues });
  /** What a sequencer's write does: the key of its spawn becomes the examined key. */
  const submit = async () => writeFile(scratch('examined-order-key.txt'), await readFile(scratch('order-key.txt'), 'utf-8'), 'utf-8');
  const passAndSubmit = async (issues: Array<Record<string, unknown>>) => {
    await automaticPass(issues);
    await submit();
    vi.mocked(spawnRun).mockClear();
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'seq-skip-'));
    (existsSync as ReturnType<typeof vi.fn>).mockReturnValue(false);
    await collects(MANIFEST);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['updatedAt', { updatedAt: '2026-06-20T00:00:00Z' }],
    ['a workflow label', { labels: ['bug', 'in-review'] }],
    ['a pickup label', { labels: ['bug', 'released'] }],
  ])('returns null and spawns nothing when only %s changed', async (_what, change) => {
    await passAndSubmit([ISSUE]);

    expect(await automaticPass([{ ...ISSUE, ...change }])).toBeNull();
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('returns null when only the workspace, PRD and spec of an issue changed', async () => {
    await passAndSubmit([ISSUE]);
    await collects([{ ...MANIFEST[0]!, inPipeline: true, hasPrd: true, ready: true }]);

    expect(await automaticPass([ISSUE])).toBeNull();
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it.each([
    ['an issue was added', [ISSUE, SECOND, { ...ISSUE, ref: 'PAN-3' }]],
    ['an issue was closed', [ISSUE, { ...SECOND, state: 'closed' }]],
    ['a title changed', [{ ...ISSUE, title: 'Renamed' }, SECOND]],
    ['a body changed', [{ ...ISSUE, description: 'New body.' }, SECOND]],
    ['a priority changed', [{ ...ISSUE, priority: 1 }, SECOND]],
    ['a blocks-main label was added', [{ ...ISSUE, labels: ['bug', 'blocks-main'] }, SECOND]],
  ])('spawns a pass when %s', async (_what, issues) => {
    await passAndSubmit([ISSUE, SECOND]);

    expect(await automaticPass(issues)).not.toBeNull();
    expect(spawnRun).toHaveBeenCalledOnce();
  });

  it('spawns again with the same facts when the earlier pass never submitted', async () => {
    await automaticPass([ISSUE]);

    expect(await automaticPass([ISSUE])).not.toBeNull();
    expect(spawnRun).toHaveBeenCalledTimes(2);
  });

  it('without skipWhenUnchanged an unchanged backlog still spawns', async () => {
    await passAndSubmit([ISSUE]);

    const result = await spawnSequencerAgent('incremental', { projectRoot: dir, issues: [ISSUE] });

    expect(result).not.toBeNull();
    expect(spawnRun).toHaveBeenCalledOnce();
  });

  it('a pass a person asks for starts at once, one minute after a pass with nothing changed (PAN-7460)', async () => {
    await passAndSubmit([ISSUE]);
    const oneMinuteAgo = new Date(Date.now() - 60_000);
    await writeFile(scratch('examined-manifest.json'), await readFile(scratch('manifest.json'), 'utf-8'), 'utf-8');
    await utimes(scratch('examined-manifest.json'), oneMinuteAgo, oneMinuteAgo);

    // The regenerate route passes no skipWhenUnchanged.
    const agent = await spawnSequencerAgent('auto', { projectRoot: dir, issues: [ISSUE] });

    expect(agent).not.toBeNull();
    expect(spawnRun).toHaveBeenCalledOnce();
  });

  it('restores the prior manifest.json and order-key.txt when spawnRun rejects', async () => {
    await mkdir(join(dir, '.pan', 'backlog'), { recursive: true });
    const priorManifestText = JSON.stringify([{ id: 'PAN-0' }]);
    await writeFile(scratch('manifest.json'), priorManifestText, 'utf-8');
    await writeFile(scratch('order-key.txt'), 'prior-key', 'utf-8');
    (spawnRun as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('already running'));

    await expect(automaticPass([ISSUE])).rejects.toThrow('already running');

    expect(await readFile(scratch('manifest.json'), 'utf-8')).toBe(priorManifestText);
    expect(await readFile(scratch('order-key.txt'), 'utf-8')).toBe('prior-key');
    const ignored = (await readFile(scratch('.gitignore'), 'utf-8')).split('\n');
    expect(ignored).toEqual(expect.arrayContaining(['order-key.txt', 'examined-order-key.txt']));
  });

  it('removes order-key.txt when the first pass ever fails to spawn', async () => {
    (spawnRun as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('already running'));

    await expect(automaticPass([ISSUE])).rejects.toThrow('already running');

    await expect(readFile(scratch('order-key.txt'), 'utf-8')).rejects.toThrow();
  });
});
