/** PAN-8025: the one merge question: it asks first, sends one request, and says what came of it. */
import type { DerivedIssueState } from '@overdeck/contracts';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeIssueKey, mergeQuestion, requestIssueMerge } from './issueMerge';
import { useResumeRecovery } from './resumeRecovery';
import { useDashboardStore } from './store';

type ToastData = { id?: string; description?: string; duration?: number; closeButton?: boolean };
const toasts = vi.hoisted(() => new Map<string, { kind: string; text: string; data: ToastData }>());
const telemetry = vi.hoisted(() => ({ capture: vi.fn(), captureException: vi.fn() }));
vi.mock('sonner', () => {
  const say = (kind: string) => (text: string, data: ToastData = {}) => { toasts.set(data.id ?? text, { kind, text, data }); };
  return { toast: { loading: say('loading'), success: say('success'), error: say('error'), dismiss: (id: string) => toasts.delete(id) } };
});
vi.mock('./telemetry', () => telemetry);
vi.mock('./wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'x-overdeck-csrf-token': 'test-csrf' })) }));
vi.mock('./refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const confirm = vi.fn(async (_options: { title: string; message: string; confirmLabel?: string }) => true);
let deps: { queryClient: QueryClient; confirm: typeof confirm };
const API = 'https://github.com/acme/api/pull/12';
const WEB = 'https://github.com/acme/web/pull/7';
/** The derived state of PAN-1 with these open pull requests. */
function derivedWith(openPrUrls: string[] | undefined, counts: Pick<DerivedIssueState, 'landedCount' | 'requiredCount'> = {}): DerivedIssueState {
  return {
    issueId: 'PAN-1', state: 'ready', attention: [], ...counts,
    pr: { url: API, number: 12, reviewState: 'approved', checks: 'green', mergeable: true, ...(openPrUrls ? { openPrUrls } : {}) },
  } as unknown as DerivedIssueState;
}
const message = () => toasts.get('merge-PAN-1');

beforeEach(() => {
  toasts.clear();
  vi.clearAllMocks();
  fetchMock.mockReset().mockResolvedValue(Response.json({ success: true }));
  confirm.mockReset().mockResolvedValue(true);
  vi.stubGlobal('fetch', fetchMock);
  deps = { queryClient: new QueryClient(), confirm };
  useResumeRecovery.getState().closeRecovery();
  useDashboardStore.setState({ derivedIssueStateByIssueId: {} });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('requestIssueMerge', () => {
  it('asks before anything is sent, then sends one request', async () => {
    let answer: (yes: boolean) => void = () => {};
    confirm.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const done = requestIssueMerge(deps, 'PAN-1');
    expect(confirm).toHaveBeenCalledWith({
      title: 'Merge PAN-1 to main?',
      message: 'Overdeck checks the review and the tests once more, then merges. This cannot be taken back with one click.',
      confirmLabel: 'Merge to main',
      focusCancel: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(message()).toBeUndefined();
    answer(true);
    expect(await done).toBe('started');
    expect(fetchMock.mock.calls).toEqual([['/api/issues/PAN-1/merge', expect.objectContaining({
      method: 'POST', credentials: 'include', headers: { 'x-overdeck-csrf-token': 'test-csrf' },
    })]]);
    expect(message()).toMatchObject({ kind: 'success', text: 'The merge of PAN-1 has started.' });
    expect(telemetry.capture).toHaveBeenCalledWith('issue_merged', { merge_kind: 'pipeline' });
  });

  it('names every open pull request before anything is sent', async () => {
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': derivedWith([API, WEB], { landedCount: 0, requiredCount: 2 }) } });
    let answer: (yes: boolean) => void = () => {};
    confirm.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const done = requestIssueMerge(deps, 'PAN-1');
    expect(confirm).toHaveBeenCalledWith({
      title: 'Merge the 2 pull requests of PAN-1?',
      message: 'This merges:\n• api #12\n• web #7\n\nOverdeck checks the review and the tests once more, then merges. '
        + 'It stops at the first one that does not merge. What is merged cannot be taken back with one click.',
      confirmLabel: 'Merge 2 pull requests',
      focusCancel: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    answer(true);
    expect(await done).toBe('started');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Cancel sends nothing and says nothing', async () => {
    confirm.mockResolvedValue(false);
    expect(await requestIssueMerge(deps, 'PAN-1')).toBe('declined');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toasts.size).toBe(0);
  });

  it('says what a merge waits for when the server queues it', async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true, outcome: 'queued', message: 'Queued for merge: PAN-2 merges first' }));
    expect(await requestIssueMerge(deps, 'PAN-1')).toBe('started');
    expect(message()).toMatchObject({ kind: 'success', data: { description: 'Queued for merge: PAN-2 merges first' } });
  });

  it.each([
    ['the reason of the server', () => Promise.resolve(Response.json({ error: 'The review is not approved' }, { status: 409 })), 'The review is not approved'],
    ['a short text', () => Promise.resolve(new Response('Bad gateway', { status: 502 })), 'Bad gateway'],
    ['the status without a text', () => Promise.resolve(new Response('', { status: 500 })), 'Overdeck answered with 500.'],
    ['a server that does not answer', () => Promise.reject(new TypeError('Failed to fetch')), 'Overdeck did not answer.'],
  ])('a merge that was refused keeps %s on the screen', async (_name, answer, description) => {
    fetchMock.mockImplementation(answer);
    expect(await requestIssueMerge(deps, 'PAN-1')).toBe('failed');
    expect(message()).toMatchObject({ kind: 'error', text: 'PAN-1 was not merged', data: { description, duration: Infinity, closeButton: true } });
    expect(telemetry.captureException).toHaveBeenCalledWith(expect.any(Error), { action: 'merge' });
    expect(telemetry.capture).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a session that can go on opens the dialog that exists for it', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'resumable', lifecycle: { agentId: 'agent-pan-1', canResumeSession: true } }, { status: 409 }));
    expect(await requestIssueMerge(deps, 'PAN-1')).toBe('recovery');
    expect(useResumeRecovery.getState().request).toMatchObject({ kind: 'resumable', agentId: 'agent-pan-1', issueId: 'PAN-1' });
    expect(message()).toBeUndefined();
  });

  it('neither asks nor sends while a merge of the issue runs', async () => {
    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const first = requestIssueMerge(deps, 'PAN-1');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(message()).toMatchObject({ kind: 'loading', text: 'Merging PAN-1…' });
    expect(deps.queryClient.isMutating({ mutationKey: mergeIssueKey('pan-1') })).toBe(1);
    expect(await requestIssueMerge(deps, 'PAN-1')).toBe('running');
    expect(confirm).toHaveBeenCalledTimes(1);
    finish(Response.json({ success: true }));
    expect(await first).toBe('started');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('mergeQuestion', () => {
  const ONE = {
    title: 'Merge PAN-1 to main?',
    message: 'Overdeck checks the review and the tests once more, then merges. This cannot be taken back with one click.',
    confirmLabel: 'Merge to main',
    focusCancel: true,
  };

  it.each<[string, DerivedIssueState | undefined]>([
    ['nothing is known of the issue', undefined],
    ['it has one pull request', derivedWith(undefined)],
    ['one of two is left', derivedWith(undefined, { landedCount: 1, requiredCount: 2 })],
  ])('stays as it was when %s', (_name, derived) => {
    expect(mergeQuestion('PAN-1', derived)).toEqual(ONE);
  });

  it('counts a pull request that could not be read', () => {
    const question = mergeQuestion('PAN-1', derivedWith([API, WEB], { landedCount: 1, requiredCount: 4 }));
    expect(question).toMatchObject({ title: 'Merge the 3 pull requests of PAN-1?', confirmLabel: 'Merge 3 pull requests' });
    expect(question.message).toContain('This merges:\n• api #12\n• web #7\n• 1 more that Overdeck could not read\n\n');
  });

  it('names the one that is known when another one could not be read', () => {
    const question = mergeQuestion('PAN-1', derivedWith(undefined, { landedCount: 0, requiredCount: 2 }));
    expect(question.title).toBe('Merge the 2 pull requests of PAN-1?');
    expect(question.message).toContain('This merges:\n• #12\n• 1 more that Overdeck could not read\n\n');
  });

  it('names none when the only known one can be the one that landed', () => {
    const derived = derivedWith(undefined, { landedCount: 1, requiredCount: 3 });
    const question = mergeQuestion('PAN-1', { ...derived, pr: { ...derived.pr!, mergeable: null } });
    expect(question.title).toBe('Merge the 2 pull requests of PAN-1?');
    expect(question.message).toContain('This merges:\n• 2 pull requests that Overdeck could not read\n\n');
    expect(question.message).not.toContain('#12');
  });
});
