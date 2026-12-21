/**
 * PAN-6395 WI-12: `pan start` prints one warning line for a waiting issue and
 * never refuses or waits longer than the timeout.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/config.js', () => ({ getDashboardApiUrl: () => 'http://localhost:3011' }));

import { startConstraintWarning } from '../start-constraint-warning.js';

const SENTENCE = 'Not startable yet: PAN-1 must land first.';

function respond(body: unknown, status = 200): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startConstraintWarning', () => {
  it('warns and starts anyway for a planned waiting issue', async () => {
    const fetchImpl = respond({ constraint: { kind: 'blocked-by', blockers: ['PAN-1'] }, constraintSentence: SENTENCE });
    expect(await startConstraintWarning('PAN-2', { fetchImpl, planned: true }))
      .toBe('Warning: Not startable yet: PAN-1 must land first. Starting anyway because you ran pan start.');
    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]))
      .toBe('http://localhost:3011/api/backlog/issue-state?issueId=PAN-2');
  });

  it('says an unplanned waiting issue will not auto-start after planning', async () => {
    const fetchImpl = respond({ constraint: { kind: 'blocked-by', blockers: ['PAN-1'] }, constraintSentence: SENTENCE });
    expect(await startConstraintWarning('PAN-2', { fetchImpl, planned: false }))
      .toBe('Warning: Not startable yet: PAN-1 must land first. pan start plans it now; work starts on its own only once the wait clears, or run pan start again after planning to start it anyway.');
  });

  it('returns null with no constraint, a failed fetch or a non-2xx answer', async () => {
    expect(await startConstraintWarning('PAN-2', { fetchImpl: respond({ constraint: null, constraintSentence: null }) })).toBeNull();
    expect(await startConstraintWarning('PAN-2', { fetchImpl: vi.fn(async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch })).toBeNull();
    expect(await startConstraintWarning('PAN-2', { fetchImpl: respond({ error: 'boom' }, 500) })).toBeNull();
  });

  it('gives up with null after 2000 ms when the dashboard never answers', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    let result: string | null | undefined;
    void startConstraintWarning('PAN-2', { fetchImpl }).then((value) => { result = value; });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeNull();
  });
});
