import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLastProjectCi } from '../github-wait/project-ci-view.js';
import {
  markEventStoreProjectionReady,
  resetEventStoreProjectionReadyForTests,
  showLastProjectCi,
  startProjectCiRefillAfterProjectionReady,
  whenEventStoreProjectionReady,
} from '../project-ci-refill-startup.js';

describe('project CI refill startup', () => {
  beforeEach(() => {
    resetEventStoreProjectionReadyForTests();
  });

  it('waits for the event-store projection subscription before starting the refill', async () => {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const timer = { unref: vi.fn() } as unknown as ReturnType<typeof setInterval>;
    const start = vi.fn(() => timer);

    const result = startProjectCiRefillAfterProjectionReady(15 * 60 * 1000, {
      whenReady: () => ready,
      start,
      isPeer: () => false,
    });

    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();

    markReady();
    await expect(result).resolves.toBe(timer);
    expect(start).toHaveBeenCalledOnce();
    // PAN-4264: the first fill waits 2 minutes, off the boot burst.
    expect(start).toHaveBeenCalledWith(15 * 60 * 1000, { initialDelayMs: 120_000, knownCi: expect.any(Function), ciHead: expect.any(Function), suitesFromEvents: expect.any(Function) });
  });

  it('shows the last known CI before the refill starts, for projects that are still the same (PAN-7660)', async () => {
    const last = (projectKey: string, repo = 'o/r', branch = 'main') => ({ projectKey, repo, branch, headSha: 'sha-old', suites: { 1: { status: 'completed', conclusion: 'success' } }, updatedAt: '2026-12-27T12:00:00.000Z' });
    const kept = new Map(Object.entries({ same: last('same'), moved: last('moved', 'o/before'), renamed: last('renamed', 'o/r', 'master'), develop: last('develop', 'o/r', 'develop') }));
    keepLastProjectCi({ get: (key: string) => (kept.has(key.slice('last:'.length)) ? { value: kept.get(key.slice('last:'.length)), at: 0 } : null) as never, set: () => undefined });
    try {
      const append = vi.fn(async (_event: { type: string; payload: unknown }) => true);
      const project = (key: string, more: object = {}) => ({ key, config: { name: key, path: '/x', github_repo: 'o/r', ...more } });
      const projects = [project('same'), project('moved'), project('renamed'), project('develop', { workspace: { default_branch: 'develop' } }), project('new')];
      await showLastProjectCi(append as never, projects as never);
      expect(append.mock.calls.map(([event]) => event)).toEqual(['same', 'develop'].map((projectKey) => expect.objectContaining({
        type: 'project.ci_head_observed', payload: expect.objectContaining({ projectKey, headSha: 'sha-old', observedAt: '2026-12-27T12:00:00.000Z', lastKnown: true }),
      })));
    } finally {
      keepLastProjectCi(null);
    }
  });

  it('starts the refill also when the last known CI cannot be shown (PAN-7660)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const order: string[] = [];
    await startProjectCiRefillAfterProjectionReady(1, {
      whenReady: async () => { order.push('ready'); }, isPeer: () => false,
      showLast: async () => { order.push('last'); throw new Error('no log'); },
      start: vi.fn(() => { order.push('refill'); return {} as never; }),
    });
    expect(order).toEqual(['ready', 'last', 'refill']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // PAN-3931: a peer shares the primary's event log; the primary runs the refill.
  it('starts no refill in a peer dashboard', async () => {
    const whenReady = vi.fn(async () => undefined);
    const start = vi.fn(() => ({ unref: vi.fn() }) as unknown as ReturnType<typeof setInterval>);

    await expect(startProjectCiRefillAfterProjectionReady(15 * 60 * 1000, {
      whenReady,
      start,
      isPeer: () => true,
    })).resolves.toBeNull();
    expect(whenReady).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('releases current and future waiters when the projection is marked ready', async () => {
    let settled = false;
    const waiting = whenEventStoreProjectionReady().then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    markEventStoreProjectionReady();
    await waiting;
    await expect(whenEventStoreProjectionReady()).resolves.toBeUndefined();

    markEventStoreProjectionReady();
    await expect(whenEventStoreProjectionReady()).resolves.toBeUndefined();
  });
});
