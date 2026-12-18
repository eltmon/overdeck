/**
 * PAN-6151: a health collection never awaits issue-state reads.
 *
 * `specialistLifecycles` answers synchronously from the last completed
 * background read, starts at most one refresh at a time, and reads through
 * the git-free batch door for live specialist panes only.
 */
import type { BackendPane, DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDerivedIssueState: vi.fn(() => {
    throw new Error('a health collection must not use the per-issue door');
  }),
}));

vi.mock('../derived-issue-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../derived-issue-state.js')>();
  return { ...actual, getDerivedIssueState: mocks.getDerivedIssueState };
});

import {
  _resetSpecialistLifecycleCacheForTests,
  SPECIALIST_REFRESH_TIMEOUT_MS,
  specialistLifecycles,
} from '../system-health-specialists.js';

type Loader = NonNullable<Parameters<typeof specialistLifecycles>[1]>;

function pane(id: string, overrides: Partial<BackendPane> = {}): BackendPane {
  return { id, harness: 'claude-code', model: 'm', state: 'working', ...overrides };
}

function derived(issueId: string, state: DerivedIssueState['state']): DerivedIssueState {
  return { issueId, state } as DerivedIssueState;
}

/** Let a settled loader's `.then` / `.finally` chain run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

beforeEach(() => {
  _resetSpecialistLifecycleCacheForTests();
  mocks.getDerivedIssueState.mockClear();
});

describe('specialistLifecycles', () => {
  it('answers synchronously while a read hangs and starts one read (ac1)', () => {
    const load = vi.fn<Loader>(() => new Promise(() => {}));
    const panes = [pane('review-1', { role: 'review', issue: 'PAN-1' })];

    for (let i = 0; i < 3; i += 1) {
      const lifecycles = specialistLifecycles(panes, load);
      expect(lifecycles).toBeInstanceOf(Map);
      expect(lifecycles.get('review-1')).toBe('warm');
    }
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('marks a merged issue\'s specialist pane orphaned after the read lands (ac2)', async () => {
    const load = vi.fn<Loader>(async () => new Map([['PAN-1', derived('PAN-1', 'merged')]]));
    const panes = [
      pane('review-1', { role: 'review', issue: 'PAN-1' }),
      pane('work-1', { role: 'work', issue: 'PAN-1' }),
      pane('conv-1', { role: 'conversation' }),
    ];

    expect(specialistLifecycles(panes, load).get('review-1')).toBe('warm');
    await flush();
    const lifecycles = specialistLifecycles(panes, load);

    expect(lifecycles.get('review-1')).toBe('orphaned');
    expect(lifecycles.get('work-1')).toBe('unknown');
    expect(lifecycles.get('conv-1')).toBe('unknown');
  });

  it('reads through the batch door with git disabled, never the per-issue door (ac3)', async () => {
    const load = vi.fn<Loader>(async () => new Map());
    const panes = [pane('test-1', { role: 'test', issue: 'pan-2' })];

    specialistLifecycles(panes, load);
    await flush();

    expect(load).toHaveBeenCalledTimes(1);
    const [ids, deps] = load.mock.calls[0] as Parameters<Loader>;
    expect([...ids]).toEqual(['PAN-2']);
    expect(deps?.panes).toBe(panes); // PAN-6177: never re-reads the inventory
    await expect(deps?.readBranch?.('/p', 'feature/pan-2')).resolves.toBeNull();
    await expect(deps?.readPrOutsidePipeline?.({} as never)).resolves.toBeUndefined();
    expect(mocks.getDerivedIssueState).not.toHaveBeenCalled();
  });

  it('leaves an exited specialist pane\'s issue out of the read (ac4)', () => {
    const load = vi.fn<Loader>(() => new Promise(() => {}));

    specialistLifecycles([
      pane('review-1', { role: 'review', issue: 'PAN-1', state: 'exited' }),
      pane('uat-3', { role: 'uat', issue: 'PAN-3' }),
    ], load);

    expect(load).toHaveBeenCalledTimes(1);
    expect([...(load.mock.calls[0] as Parameters<Loader>)[0]]).toEqual(['PAN-3']);
  });

  it('keeps the previous finished set when a refresh fails, and retries on the next call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const panes = [pane('review-1', { role: 'review', issue: 'PAN-1' })];
    specialistLifecycles(panes, async () => new Map([['PAN-1', derived('PAN-1', 'closed')]]));
    await flush();

    const failing = vi.fn<Loader>(async () => { throw new Error('forge down'); });
    expect(specialistLifecycles(panes, failing).get('review-1')).toBe('orphaned');
    await flush();
    expect(specialistLifecycles(panes, failing).get('review-1')).toBe('orphaned');
    expect(failing).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('a hung specialist read (PAN-6177)', () => {
  const panes = [pane('review-1', { role: 'review', issue: 'PAN-1' })];

  function controlled() {
    let resolve!: (states: Map<string, DerivedIssueState>) => void;
    const promise = new Promise<Map<string, DerivedIssueState>>((r) => { resolve = r; });
    return { promise, resolve };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    _resetSpecialistLifecycleCacheForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('replaces a hung read after SPECIALIST_REFRESH_TIMEOUT_MS (ac1)', async () => {
    const load = vi.fn<Loader>(() => new Promise(() => {}));

    specialistLifecycles(panes, load);
    await vi.advanceTimersByTimeAsync(SPECIALIST_REFRESH_TIMEOUT_MS - 1);
    specialistLifecycles(panes, load);
    expect(load).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    specialistLifecycles(panes, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never lets a late result from an abandoned read overwrite the newer read (ac2)', async () => {
    const read1 = controlled();
    const read2 = controlled();
    const load = vi.fn<Loader>()
      .mockImplementationOnce(() => read1.promise)
      .mockImplementationOnce(() => read2.promise)
      .mockImplementation(() => new Promise(() => {}));

    specialistLifecycles(panes, load);
    await vi.advanceTimersByTimeAsync(SPECIALIST_REFRESH_TIMEOUT_MS);
    specialistLifecycles(panes, load);
    read2.resolve(new Map([['PAN-1', derived('PAN-1', 'working')]]));
    await flush();
    expect(specialistLifecycles(panes, load).get('review-1')).toBe('warm');

    read1.resolve(new Map([['PAN-1', derived('PAN-1', 'merged')]]));
    await flush();
    expect(specialistLifecycles(panes, load).get('review-1')).toBe('warm');
  });

  it('never lets an abandoned read settling late clear the newer in-flight read (ac3)', async () => {
    const read1 = controlled();
    const load = vi.fn<Loader>()
      .mockImplementationOnce(() => read1.promise)
      .mockImplementation(() => new Promise(() => {}));

    specialistLifecycles(panes, load);
    await vi.advanceTimersByTimeAsync(SPECIALIST_REFRESH_TIMEOUT_MS);
    specialistLifecycles(panes, load);
    expect(load).toHaveBeenCalledTimes(2);

    read1.resolve(new Map());
    await flush();
    specialistLifecycles(panes, load);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
