/** PAN-8036: the two force questions: they ask first, say what they skip, send one request, and say what came of it. */
import type { DerivedIssueState } from '@overdeck/contracts';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestForceApprove, requestForceMerge } from './issueForce';
import { useDashboardStore } from './store';

type ToastData = { id?: string; description?: string; duration?: number; closeButton?: boolean };
const toasts = vi.hoisted(() => new Map<string, { kind: string; text: string; data: ToastData }>());
const telemetry = vi.hoisted(() => ({ capture: vi.fn(), captureException: vi.fn() }));
vi.mock('sonner', () => {
  const say = (kind: string) => (text: string, data: ToastData = {}) => { toasts.set(data.id ?? text, { kind, text, data }); };
  return { toast: { loading: say('loading'), success: say('success'), error: say('error'), dismiss: (id: string) => toasts.delete(id) } };
});
vi.mock('./telemetry', () => telemetry);
vi.mock('./refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const API = 'https://github.com/acme/api/pull/12';
const WEB = 'https://gitlab.example.com/acme/web/-/merge_requests/7';
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const confirm = vi.fn(async (_options: { title: string; message: string; confirmLabel?: string; variant?: string }) => true);
let deps: { queryClient: QueryClient; confirm: typeof confirm };
const said = () => toasts.get('force-PAN-1');
const question = () => confirm.mock.calls[0]![0];

function setPr(url: string, openPrUrls?: string[]) {
  const derived = { issueId: 'PAN-1', state: 'in-review', attention: [], pr: { url, number: 12, reviewState: 'none', checks: 'red', mergeable: true, ...(openPrUrls ? { openPrUrls } : {}) } };
  useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': derived as unknown as DerivedIssueState } });
}

beforeEach(() => {
  toasts.clear();
  vi.clearAllMocks();
  fetchMock.mockReset().mockResolvedValue(Response.json({ success: true, results: [{ repoKey: 'api', approved: true }] }));
  confirm.mockReset().mockResolvedValue(true);
  vi.stubGlobal('fetch', fetchMock);
  deps = { queryClient: new QueryClient(), confirm };
  setPr(API);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('the questions', () => {
  it('force approve says that it skips the review, and that a merge can follow by itself', async () => {
    await requestForceApprove(deps, 'PAN-1');
    expect(question()).toEqual({
      title: 'Force approve PAN-1?',
      message: 'This approves #12 on GitHub. It skips the review by Overdeck.\n\nIt does not merge now. If this issue merges by itself, '
        + 'Overdeck merges it when its tests are green, and does not wait for a review that still runs. To prevent that, set it to Hold first.',
      confirmLabel: 'Force approve',
      requiredText: 'Force approve',
      focusCancel: true,
    });
  });

  it('force merge names the pull request, what it skips and what is still checked', async () => {
    await requestForceMerge(deps, 'PAN-1');
    expect(question()).toEqual({
      title: 'Force merge PAN-1?',
      message: "This merges #12 on GitHub now. It skips:\n• Overdeck's review and tests\n"
        + '• the update of the branch from main, and the checks after it\n'
        + '• the cleanup after the merge: labels, the ticket, the test stack\n\n'
        + 'Still checked: the merge rules of the repository and the evidence for the acceptance criteria.\n\n'
        + 'You do the cleanup yourself. This cannot be taken back with one click.',
      confirmLabel: 'Force merge',
      requiredText: 'Force merge',
      variant: 'destructive',
    });
  });

  it('name every open pull request and each service', async () => {
    setPr(API, [API, WEB]);
    await requestForceMerge(deps, 'PAN-1');
    expect(question().message).toContain('This merges api #12 and web !7 on GitHub and GitLab now.');
    expect(question().message).toContain('It stops at the first one that does not merge. You do the cleanup yourself.');
    confirm.mockClear();
    await requestForceApprove(deps, 'PAN-1');
    expect(question().message).toContain('This approves api #12 and web !7 on GitHub and GitLab.');
  });

  it('say that other repositories of the issue were not read', async () => {
    const known = useDashboardStore.getState().derivedIssueStateByIssueId['PAN-1']!;
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { ...known, landedCount: 0, requiredCount: 3 } } });
    await requestForceApprove(deps, 'PAN-1');
    expect(question().message).toContain('This approves #12 on GitHub. It also tries 2 repositories of this issue that Overdeck could not read. It skips');
    confirm.mockClear();
    await requestForceMerge(deps, 'PAN-1');
    expect(question().message).toContain('This merges #12 on GitHub now. It also tries 2 repositories of this issue that Overdeck could not read. It skips:');
    expect(question().message).toContain('It stops at the first one that does not merge.');
  });
});

describe.each([
  ['requestForceApprove', requestForceApprove, '/api/issues/PAN-1/forge-approve', 'PAN-1 is approved.', 'PAN-1 was not approved'],
  ['requestForceMerge', requestForceMerge, '/api/issues/PAN-1/forge-merge', 'The forced merge of PAN-1 has started.', 'PAN-1 was not merged'],
] as const)('%s', (_name, force, url, success, failure) => {
  it('sends nothing before the answer, and one request after a yes', async () => {
    let answer: (yes: boolean) => void = () => {};
    confirm.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const done = force(deps, 'PAN-1');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toasts.size).toBe(0);
    answer(true);
    expect(await done).toBe('done');
    expect(fetchMock.mock.calls).toEqual([[url, expect.objectContaining({ method: 'POST' })]]);
    expect(said()).toMatchObject({ kind: 'success', text: success });
  });

  it('Cancel sends nothing and says nothing', async () => {
    confirm.mockResolvedValue(false);
    expect(await force(deps, 'PAN-1')).toBe('declined');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toasts.size).toBe(0);
  });

  it.each([
    ['the reason of the server', () => Promise.resolve(Response.json({ error: 'No merge set found' }, { status: 404 })), 'No merge set found'],
    ['a server that does not answer', () => Promise.reject(new TypeError('Failed to fetch')), 'Overdeck did not answer.'],
  ])('keeps %s on the screen', async (_case, answer, description) => {
    fetchMock.mockImplementation(answer);
    expect(await force(deps, 'PAN-1')).toBe('failed');
    expect(said()).toMatchObject({ kind: 'error', text: failure, data: { description, duration: Infinity, closeButton: true } });
  });

  it('neither asks nor sends while a force of the issue runs', async () => {
    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const first = force(deps, 'PAN-1');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await requestForceApprove(deps, 'PAN-1')).toBe('running');
    expect(await requestForceMerge(deps, 'pan-1')).toBe('running');
    expect(confirm).toHaveBeenCalledTimes(1);
    finish(Response.json({ success: true }));
    expect(await first).toBe('done');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('what came of it', () => {
  it('an approval that failed in a repository (207) names it with its reason', async () => {
    fetchMock.mockResolvedValue(Response.json({
      success: false,
      results: [{ repoKey: 'api', approved: true }, { repoKey: 'web', approved: false, error: 'You cannot approve your own' }, { repoKey: 'docs', approved: false }],
    }, { status: 207 }));
    expect(await requestForceApprove(deps, 'PAN-1')).toBe('failed');
    expect(said()).toMatchObject({
      kind: 'error', text: 'PAN-1 is not approved everywhere',
      data: { description: 'web: You cannot approve your own\ndocs: no reason was given', duration: Infinity },
    });
  });

  it('a repository without a pull request is no failure, and an issue without any was not approved', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ success: true, results: [{ repoKey: 'api', approved: true }, { repoKey: 'docs', approved: false, noPullRequest: true }] }));
    expect(await requestForceApprove(deps, 'PAN-1')).toBe('done');
    fetchMock.mockResolvedValueOnce(Response.json({ success: false, results: [{ repoKey: 'api', approved: false, noPullRequest: true }] }, { status: 207 }));
    expect(await requestForceApprove(deps, 'PAN-1')).toBe('failed');
    expect(said()).toMatchObject({ kind: 'error', text: 'PAN-1 was not approved', data: { description: 'It has no pull request.' } });
  });

  it.each([[API, 'github'], [WEB, 'gitlab']])('a forced merge of %s is counted for its service', async (url, forge) => {
    setPr(url);
    await requestForceMerge(deps, 'PAN-1');
    expect(telemetry.capture.mock.calls).toEqual([['force_merge_triggered', { forge }]]);
  });

  it('a forced merge that failed is reported, and not counted', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'Cannot merge' }, { status: 409 }));
    await requestForceMerge(deps, 'PAN-1');
    expect(telemetry.captureException).toHaveBeenCalledWith(expect.any(Error), { action: 'force_merge' });
    expect(telemetry.capture).not.toHaveBeenCalled();
  });
});
