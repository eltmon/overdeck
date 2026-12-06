/**
 * PAN-4753 WI-10: the batch card. A voided batch shows "voided" and its
 * stored reason; Merge batch is offered only for promotable statuses and asks
 * inline; the WI-9 stack-unhealthy refusal needs a reason to merge anyway;
 * a live batch's member chip offers Merge alone, which confirms first.
 * PAN-5680: any other refusal stays on the card, and a promote with no answer
 * stops waiting after BATCH_MERGE_WAIT_MS.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchCard } from '../BatchCard';
import type { UatGenerationPayload } from '../boardTypes';
import { BATCH_MERGE_NO_ANSWER, BATCH_MERGE_WAIT_MS } from '../trainCopy';
import { callsTo, errorResponse, gen, mockFetch, renderWithClient } from './fixtures';

const mocks = vi.hoisted(() => ({ confirm: vi.fn(async (_opts: { title: string; message: string }) => true) }));

vi.mock('../../../DialogProvider', () => ({ useConfirm: () => mocks.confirm }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const PROMOTE = 'POST /api/merge-train/generations/min-otter-1101-4/promote';

function renderCard(g: UatGenerationPayload, hero = true) {
  return renderWithClient(<BatchCard gen={g} projectKey="myn" projectName="mind-your-now" hero={hero} />);
}

describe('BatchCard', () => {
  beforeEach(() => {
    mocks.confirm.mockClear();
    mocks.confirm.mockResolvedValue(true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('an invalidated batch shows "voided" and its status reason, with no Merge button', () => {
    mockFetch({});
    renderCard(gen({ status: 'invalidated', statusReason: 'MIN-1102 was merged on its own, outside the batch' }), false);
    expect(screen.getByTestId('batch-status-min-otter-1101-4').textContent).toBe('voided');
    expect(screen.getByTestId('batch-reason-min-otter-1101-4').textContent).toBe('MIN-1102 was merged on its own, outside the batch');
    expect(screen.queryByTestId('batch-merge-min-otter-1101-4')).toBeNull();
  });

  it('a merged batch reads "merged" without version sync, and keeps the ship text with it (PAN-5364)', () => {
    mockFetch({});
    const { unmount } = renderCard(gen({ status: 'promoted', versionSyncConfigured: false }), false);
    expect(screen.getByTestId('batch-status-min-otter-1101-4').textContent).toBe('merged');
    unmount();
    renderCard(gen({ status: 'promoted', versionSyncConfigured: true, shipStatus: null }), false);
    expect(screen.getByTestId('batch-status-min-otter-1101-4').textContent).toBe('merged · version not shipped');
  });

  it('PAN-5966: a superseded batch shows its reason but offers no Merge batch button', () => {
    mockFetch({});
    renderCard(gen({ status: 'superseded', statusReason: 'replaced by uat/min-otter-1101-5' }), false);
    expect(screen.getByTestId('batch-status-min-otter-1101-4').textContent).toBe('superseded');
    expect(screen.getByTestId('batch-reason-min-otter-1101-4').textContent).toContain('replaced by');
    expect(screen.queryByTestId('batch-merge-min-otter-1101-4')).toBeNull();
  });

  it('PAN-5995: a partially promoted ready batch shows its reason and still offers Merge batch to resume', () => {
    mockFetch({});
    renderCard(gen({ status: 'ready', statusReason: 'partially promoted: resume promote' }));
    expect(screen.getByTestId('batch-reason-min-otter-1101-4').textContent).toBe('partially promoted: resume promote');
    expect(screen.getByTestId('batch-merge-min-otter-1101-4')).toBeTruthy();
  });

  it.each([
    ['ready', true],
    ['superseded', false],
    ['assembling', false],
    ['invalidated', false],
    ['promoted', false],
    ['failed', false],
  ] as const)('%s: Merge batch button present = %s', (status, present) => {
    mockFetch({});
    renderCard(gen({ status }));
    expect(screen.queryByTestId('batch-merge-min-otter-1101-4') !== null).toBe(present);
  });

  it('a ready batch reads "ready to test" and lists held-out members with reasons', () => {
    mockFetch({});
    renderCard(gen({ heldOut: [{ issueId: 'MIN-1109', reason: 'conflict with main in web/src/pages/Today.tsx' }] }));
    expect(screen.getByTestId('batch-status-min-otter-1101-4').textContent).toBe('ready to test');
    expect(screen.getByTestId('batch-held-MIN-1109').textContent).toContain('held out · conflict with main');
  });

  it('Merge batch asks inline, then promotes', async () => {
    const fetchImpl = mockFetch({ [PROMOTE]: { mergeSha: 'abc', members: ['MIN-1102', 'MIN-1106'] } });
    renderCard(gen());
    fireEvent.click(screen.getByTestId('batch-merge-min-otter-1101-4'));
    expect(screen.getByTestId('batch-merge-confirm-min-otter-1101-4').textContent).toContain('Lands exactly the tree you tested.');
    expect(callsTo(fetchImpl, 'POST', '/promote')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('batch-merge-confirm-submit-min-otter-1101-4'));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/promote')).toHaveLength(1));
  });

  it('stack-unhealthy: shows the message, and Merge anyway requires a reason', async () => {
    const fetchImpl = mockFetch({
      [PROMOTE]: errorResponse(409, { success: false, reason: 'stack-unhealthy', message: 'UAT stack is degraded; start it and test, or merge anyway with a reason' }),
    });
    renderCard(gen());
    fireEvent.click(screen.getByTestId('batch-merge-min-otter-1101-4'));
    fireEvent.click(screen.getByTestId('batch-merge-confirm-submit-min-otter-1101-4'));
    const panel = await screen.findByTestId('batch-stack-unhealthy-min-otter-1101-4');
    expect(panel.textContent).toContain('UAT stack is degraded');

    fireEvent.click(screen.getByRole('button', { name: 'Merge anyway…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge with this reason' }));
    expect(screen.getByText('A reason is required to merge without a healthy UAT stack.')).toBeTruthy();
    expect(callsTo(fetchImpl, 'POST', '/promote')).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Why merge without a healthy UAT stack?'), { target: { value: 'tested on staging' } });
    fireEvent.click(screen.getByRole('button', { name: 'Merge with this reason' }));
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/promote')).toHaveLength(2));
    const [, init] = callsTo(fetchImpl, 'POST', '/promote')[1]!;
    expect(JSON.parse(String(init?.body))).toEqual({ overrideStackHealth: true, overrideReason: 'tested on staging' });
  });

  // PAN-5680: a refusal stays on the card; it is not only a toast.
  it('a member-not-ready refusal stays on the card with its reason, and the button reads Merge again', async () => {
    mockFetch({
      [PROMOTE]: errorResponse(409, {
        success: false,
        reason: 'member-not-ready',
        message: 'uat/min-otter-1101-4 contains member(s) the pipeline has not cleared to merge: MIN-1102 (state could not be read (the merge gate did not answer within 60 s))',
      }),
    });
    renderCard(gen());
    fireEvent.click(screen.getByTestId('batch-merge-min-otter-1101-4'));
    fireEvent.click(screen.getByTestId('batch-merge-confirm-submit-min-otter-1101-4'));

    const error = await screen.findByTestId('batch-merge-error-min-otter-1101-4');
    expect(error.textContent).toContain('did not merge');
    expect(error.textContent).toContain('MIN-1102 (state could not be read');
    expect(screen.getByTestId('batch-merge-min-otter-1101-4').textContent).not.toBe('Merging…');
  });

  describe('a promote with no answer (PAN-5680)', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    // CodeRabbit: headers can arrive while the body stalls; the deadline
    // covers the body read, and an aborted read is never a success.
    it('stops waiting when the response body stalls after the headers', async () => {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/dashboard/session')) {
          return { ok: true, status: 200, json: async () => ({ csrfToken: 'test-csrf-token' }) } as Response;
        }
        if (String(input).includes('/promote')) {
          return {
            ok: true,
            status: 200,
            json: () => new Promise((_, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            }),
          } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      });
      vi.stubGlobal('fetch', fetchImpl);
      renderCard(gen());
      fireEvent.click(screen.getByTestId('batch-merge-min-otter-1101-4'));
      fireEvent.click(screen.getByTestId('batch-merge-confirm-submit-min-otter-1101-4'));
      await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/promote')).toHaveLength(1));

      await act(async () => { await vi.advanceTimersByTimeAsync(BATCH_MERGE_WAIT_MS); });

      const error = await screen.findByTestId('batch-merge-error-min-otter-1101-4');
      expect(error.textContent).toBe(BATCH_MERGE_NO_ANSWER);
    });

    it('stops waiting after BATCH_MERGE_WAIT_MS and says the merge may still be running', async () => {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/dashboard/session')) {
          return { ok: true, status: 200, json: async () => ({ csrfToken: 'test-csrf-token' }) } as Response;
        }
        if (String(input).includes('/promote')) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          });
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      });
      vi.stubGlobal('fetch', fetchImpl);
      renderCard(gen());
      fireEvent.click(screen.getByTestId('batch-merge-min-otter-1101-4'));
      fireEvent.click(screen.getByTestId('batch-merge-confirm-submit-min-otter-1101-4'));
      await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/promote')).toHaveLength(1));
      expect(screen.getByTestId('batch-merge-min-otter-1101-4').textContent).toBe('Merging…');

      await act(async () => { await vi.advanceTimersByTimeAsync(BATCH_MERGE_WAIT_MS); });

      const error = await screen.findByTestId('batch-merge-error-min-otter-1101-4');
      expect(error.textContent).toBe(BATCH_MERGE_NO_ANSWER);
      expect(screen.getByTestId('batch-merge-min-otter-1101-4').textContent).not.toBe('Merging…');
    });
  });

  it('a live batch member offers Merge alone, which confirms naming the batch', async () => {
    const fetchImpl = mockFetch({ 'POST /api/merge-train/merge-next': { outcomes: [{ issueId: 'MIN-1102', result: 'merged' }] } });
    renderCard(gen());
    fireEvent.click(screen.getByTestId('batch-member-MIN-1102'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Merge alone…' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]![0].message).toBe(
      'Merge MIN-1102 alone? This voids batch min-otter-1101-4; its other members wait for the next batch.',
    );
    await waitFor(() => expect(callsTo(fetchImpl, 'POST', '/api/merge-train/merge-next')).toHaveLength(1));
    const [, init] = callsTo(fetchImpl, 'POST', '/api/merge-train/merge-next')[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ n: 1, project: 'myn', issueId: 'MIN-1102' });
  });

  it('the hero ready batch opens What to UAT, with the plan-not-found line', () => {
    mockFetch({});
    renderCard(gen());
    const uat = screen.getByTestId('batch-uat-min-otter-1101-4');
    expect(uat.textContent).toContain('Swipe left shows Snooze');
    expect(uat.textContent).toContain('Plan not found: no acceptance criteria. Exercise the feature described above.');
  });
});
