/** PAN-6708 WI-10: the host's timelapse source — build wait, phase changes, result mapping, shared waits. */
import type { TimelapseSharePayload } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TimelapseBuildResult } from '../../services/timelapse-builds.js';
import { TIMELAPSE_MAX_WAIT_MS, TimelapseBridge, type TimelapseBridgeDeps } from '../timelapse-bridge.js';

const DATA = { format: 'overdeck-timelapse-packed', schemaVersion: 1, paths: [], authors: [], commits: [] };
const READY: TimelapseBuildResult = { status: 'ready', headSha: 'abcdef1234', forkT: null, data: DATA as never };

function building(phase: 'git' | 'attribution' | 'spend' | 'assemble'): TimelapseBuildResult {
  return { status: 'building', phase, startedAt: 1 };
}

function deps(answers: TimelapseBuildResult[], last: TimelapseBuildResult = READY) {
  const queue = [...answers];
  const d = {
    get: vi.fn(async () => queue.shift() ?? last),
    exportData: vi.fn(() => ({ sanitized: true })),
    title: vi.fn(async () => 'Timelapse · Alpha'),
  } satisfies TimelapseBridgeDeps;
  return d;
}

function sink() {
  const payloads: TimelapseSharePayload[] = [];
  return { payloads, send: (payload: TimelapseSharePayload) => payloads.push(payload) };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('TimelapseBridge', () => {
  it('sends one data payload when the build is ready at once', async () => {
    const d = deps([]);
    const s = sink();
    await new TimelapseBridge('project:alpha', d).attach(s);
    await flush();
    expect(s.payloads).toEqual([{ kind: 'data', title: 'Timelapse · Alpha', headSha: 'abcdef1234', forkT: null, data: { sanitized: true } }]);
    expect(d.get).toHaveBeenCalledWith({ kind: 'project', projectKey: 'alpha' });
    expect(d.exportData).toHaveBeenCalledWith(READY);
  });

  it('sends each build phase once, then the data', async () => {
    const d = deps([building('git'), building('git'), building('attribution')]);
    const s = sink();
    await new TimelapseBridge('workspace:ws-1', d).attach(s);
    await flush();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(s.payloads.map((p) => (p.kind === 'building' ? `building ${p.phase}` : p.kind))).toEqual([
      'building git',
      'building attribution',
      'data',
    ]);
    expect(d.get).toHaveBeenCalledTimes(4);
    expect(d.get).toHaveBeenCalledWith({ kind: 'workspace', workspaceId: 'ws-1' });
  });

  it('gives up after the maximum wait with build_failed', async () => {
    const d = deps([], building('spend'));
    const s = sink();
    await new TimelapseBridge('project:alpha', d).attach(s);
    await flush();
    await vi.advanceTimersByTimeAsync(TIMELAPSE_MAX_WAIT_MS - 1_000);
    expect(s.payloads).toEqual([{ kind: 'building', phase: 'spend' }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.payloads.at(-1)).toEqual({ kind: 'unavailable', reason: 'build_failed' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.payloads).toHaveLength(2);
  });

  it.each([
    [{ status: 'not-git' } as TimelapseBuildResult, 'not_a_git_repo'],
    [{ status: 'not-found', error: 'unknown-project' } as TimelapseBuildResult, 'target_not_found'],
    [{ status: 'failed', error: 'boom' } as TimelapseBuildResult, 'build_failed'],
  ])('maps %j to unavailable %s', async (result, reason) => {
    const s = sink();
    await new TimelapseBridge('project:alpha', deps([result])).attach(s);
    await flush();
    expect(s.payloads).toEqual([{ kind: 'unavailable', reason }]);
  });

  it('answers a malformed target id with target_not_found and never asks the build service', async () => {
    const d = deps([]);
    const s = sink();
    await new TimelapseBridge('issue:PAN-1', d).attach(s);
    expect(s.payloads).toEqual([{ kind: 'unavailable', reason: 'target_not_found' }]);
    expect(d.get).not.toHaveBeenCalled();
  });

  it('shares one wait between sinks: one get per poll and one sanitize', async () => {
    const d = deps([building('git'), building('git')]);
    const bridge = new TimelapseBridge('project:alpha', d);
    const a = sink();
    const b = sink();
    await bridge.attach(a);
    await bridge.attach(b);
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(d.get).toHaveBeenCalledTimes(3);
    expect(d.exportData).toHaveBeenCalledTimes(1);
    expect(a.payloads.map((p) => p.kind)).toEqual(['building', 'data']);
    expect(b.payloads).toEqual(a.payloads);
    // A later viewer of the same head gets the memoized payload.
    const c = sink();
    await bridge.attach(c);
    await flush();
    expect(c.payloads).toEqual([a.payloads[1]]);
    expect(d.exportData).toHaveBeenCalledTimes(1);
  });

  it('sends nothing more after detach, and nothing after close', async () => {
    const d = deps([building('git')]);
    const bridge = new TimelapseBridge('project:alpha', d);
    const s = sink();
    const detach = await bridge.attach(s);
    await flush();
    detach();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.payloads).toEqual([{ kind: 'building', phase: 'git' }]);
    expect(d.get).toHaveBeenCalledTimes(1);

    bridge.close();
    const late = sink();
    const noop = await bridge.attach(late);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(late.payloads).toEqual([]);
    expect(noop()).toBeUndefined();
  });

  it('falls back to the target id when the title lookup fails', async () => {
    const d = deps([]);
    d.title.mockRejectedValueOnce(new Error('no project'));
    const s = sink();
    await new TimelapseBridge('project:alpha', d).attach(s);
    await flush();
    expect(s.payloads[0]).toMatchObject({ kind: 'data', title: 'project:alpha' });
  });

  it('answers build_failed when the export data cannot be built', async () => {
    const d = deps([]);
    d.exportData.mockImplementationOnce(() => {
      throw new Error('bad data');
    });
    const s = sink();
    await new TimelapseBridge('project:alpha', d).attach(s);
    await flush();
    expect(s.payloads).toEqual([{ kind: 'unavailable', reason: 'build_failed' }]);
  });

  it('answers build_failed at the deadline even while a build-service call hangs', async () => {
    const d = deps([]);
    d.get.mockImplementation(() => new Promise<TimelapseBuildResult>(() => {}));
    const s = sink();
    await new TimelapseBridge('project:alpha', d).attach(s);
    await vi.advanceTimersByTimeAsync(TIMELAPSE_MAX_WAIT_MS - 1);
    expect(s.payloads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.payloads).toEqual([{ kind: 'unavailable', reason: 'build_failed' }]);
  });

  it('gives a viewer that joins late its own full wait', async () => {
    const d = deps([], building('git'));
    const bridge = new TimelapseBridge('project:alpha', d);
    const early = sink();
    await bridge.attach(early);
    await vi.advanceTimersByTimeAsync(200_000);
    const late = sink();
    await bridge.attach(late);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(early.payloads.at(-1)).toEqual({ kind: 'unavailable', reason: 'build_failed' });
    expect(late.payloads).toEqual([{ kind: 'building', phase: 'git' }]);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(late.payloads.at(-1)).toEqual({ kind: 'unavailable', reason: 'build_failed' });
  });

  it('sanitizes a fresher result at the same head again', async () => {
    const fresher: TimelapseBuildResult = { ...READY, data: { ...DATA } as never };
    const d = deps([READY, fresher]);
    const bridge = new TimelapseBridge('project:alpha', d);
    await bridge.attach(sink());
    await flush();
    await bridge.attach(sink());
    await flush();
    expect(d.exportData).toHaveBeenCalledTimes(2);
  });

  it('keeps the title within the 200 characters a viewer accepts', async () => {
    const d = deps([]);
    d.title.mockResolvedValueOnce(`Timelapse · ${'n'.repeat(250)}`);
    const s = sink();
    await new TimelapseBridge('project:alpha', d).attach(s);
    await flush();
    expect((s.payloads[0] as { title: string }).title).toHaveLength(200);
  });
});
