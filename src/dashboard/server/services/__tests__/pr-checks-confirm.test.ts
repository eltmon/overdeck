import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PullRequestSnapshot } from '@overdeck/contracts';
import { FINISHED_CI } from '../../../../lib/ci/__tests__/check-rows.fixture.js';
import { CONFIRM_RETRY_MS, CONFIRM_SPACING_MS, createChecksConfirmer } from '../pr-checks-confirm.js';

const KEY = { host: 'github.com', repository: 'eltmon/overdeck', number: 42 };
const row = { headRefOid: 'sha-1', statusCheckRollup: [...FINISHED_CI] };
const snapshot = { state: 'open', checks: 'green', mergeable: true } as PullRequestSnapshot;
const runs = (status: string, conclusion: string | null) => ({ workflow_runs: [{ id: 1, path: '.github/workflows/ci.yml', status, conclusion }] });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('createChecksConfirmer (PAN-6339)', () => {
  it('shares one read between waits, spaces the next, and keeps a confirmed head until its rows change', async () => {
    const ghApi = vi.fn(async (): Promise<unknown> => runs('in_progress', null));
    const confirm = createChecksConfirmer(() => ghApi);
    const both = await Promise.all([confirm(KEY, row, snapshot), confirm(KEY, row, snapshot)]);
    expect(both.map(({ checks }) => checks)).toEqual(['pending', 'pending']);
    expect(ghApi).toHaveBeenCalledTimes(1);

    ghApi.mockImplementation(async () => runs('completed', 'success'));
    expect((await confirm(KEY, row, snapshot)).checks).toBe('pending');
    await vi.advanceTimersByTimeAsync(CONFIRM_SPACING_MS);
    const next = await Promise.all([confirm(KEY, row, snapshot), confirm(KEY, row, snapshot)]);
    expect(next.map(({ checks }) => checks)).toEqual(['green', 'green']);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
    expect(ghApi).toHaveBeenCalledTimes(2);

    await confirm(KEY, { ...row, headRefOid: 'sha-2' }, snapshot);
    expect(ghApi).toHaveBeenCalledTimes(3);
  });

  it('a failed read is pending, and is tried again after a minute', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ghApi = vi.fn(async (): Promise<unknown> => { throw new Error('HTTP 502'); });
    const confirm = createChecksConfirmer(() => ghApi);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('pending');
    ghApi.mockImplementation(async () => runs('completed', 'success'));
    await vi.advanceTimersByTimeAsync(CONFIRM_RETRY_MS - 1);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
  });

  it('leaves a merged PR and a PR whose rows do not pass alone', async () => {
    const ghApi = vi.fn(async () => runs('completed', 'success'));
    const confirm = createChecksConfirmer(() => ghApi);
    const merged = { ...snapshot, state: 'merged' } as PullRequestSnapshot;
    const red = { ...snapshot, checks: 'red' } as PullRequestSnapshot;
    expect(await confirm(KEY, row, merged)).toBe(merged);
    expect(await confirm(KEY, { ...row, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }, red)).toBe(red);
    expect(ghApi).not.toHaveBeenCalled();
  });
});
