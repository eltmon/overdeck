/**
 * PAN-6515: acceptance results in Work — the panel and its three variants.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import {
  AcceptancePanel,
  AcceptanceSummary,
  type AcceptanceCriterionView,
  type AcceptanceIssueView,
  type AcceptanceReceiptSummary,
} from '../factory-results';

const OLD = '1a2b3c4d'.padEnd(40, '0');
const HEAD = '9f8e7d6c'.padEnd(40, '0');

function receipt(over: Partial<AcceptanceReceiptSummary> = {}): AcceptanceReceiptSummary {
  return {
    evaluationId: '11111111-1111-4111-8111-111111111111',
    scenarioDigest: 'sha256:a',
    replayOf: null,
    commit: HEAD,
    outcome: 'pass',
    reason: null,
    detail: null,
    observations: [],
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:00:01.000Z',
    durationMs: 1000,
    evidence: [{ name: 'evaluator.log', bytes: 10 }],
    dropped: [],
    replayable: true,
    ...over,
  };
}

function criterion(over: Partial<AcceptanceCriterionView> = {}): AcceptanceCriterionView {
  return {
    itemId: 'intake',
    subItemId: 'intake.ac1',
    title: 'Restores the last tab after a refresh',
    scenarioId: 'restore-tab',
    status: 'passed',
    reason: null,
    receipt: receipt(),
    receiptCount: 1,
    followUps: [],
    ...over,
  };
}

const passed = criterion();
const failed = criterion({
  subItemId: 'intake.ac2',
  title: 'Retries once',
  scenarioId: 'retry-once',
  status: 'failed',
  receipt: receipt({
    outcome: 'fail',
    observations: [{ name: 'runs', expected: '1 run(s), 0 rejected', actual: '2 run(s), 0 rejected', passed: false }],
  }),
});
const stale = criterion({
  subItemId: 'intake.ac3',
  title: 'Keeps the filter',
  scenarioId: 'keep-filter',
  status: 'stale',
  reason: 'older-commit',
  receipt: receipt({ commit: OLD, outcome: 'pass' }),
});

function readyView(criteria: AcceptanceCriterionView[]): AcceptanceIssueView {
  const counts = { passed: 0, failed: 0, absent: 0, stale: 0, unavailable: 0 };
  for (const c of criteria) counts[c.status] += 1;
  return { issueId: 'PAN-1', status: 'ready', head: { sha: HEAD, source: 'workspace' }, criteria, counts, replays: [] };
}

function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return rtlRender(ui, { wrapper });
}

type AcceptanceAnswer = Response | (() => Promise<Response>);
type OtherAnswer = (url: string, init?: RequestInit) => Response | undefined;

/** Stub fetch: the project resolver's two reads, the acceptance read, and any replay or evidence answers. */
function stubFetch(acceptance: AcceptanceAnswer, other: OtherAnswer = () => undefined) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([{ key: 'proj', name: 'proj', path: '/p', linearTeam: 'PAN' }]);
    if (url === '/api/conversations') return Response.json([]);
    const answer = other(url, init);
    if (answer) return answer;
    if (url.startsWith('/api/projects/proj/acceptance') && init?.method === undefined) {
      return typeof acceptance === 'function' ? acceptance() : acceptance.clone();
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function projectView(view: AcceptanceIssueView, enabled = true) {
  return Response.json({ projectKey: 'proj', enabled, issues: enabled ? { 'PAN-1': view } : {} });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AcceptanceSummary and AcceptancePanel (PAN-6515)', () => {
  it('results applies the configured behavior', async () => {
    // A revision change: an old green result renders as stale with the D-11 sentence, never as passed.
    render(<AcceptanceSummary view={readyView([stale])} projectKey="proj" variant="full" />);
    const staleRow = screen.getByTestId('acceptance-criterion');
    expect(within(staleRow).getByTestId('acceptance-status').textContent).toBe('stale');
    expect(staleRow.textContent).toContain('Results are for 1a2b3c4d; the current head is 9f8e7d6c');
    expect(staleRow.textContent).not.toContain('passed');
    expect(staleRow.textContent).not.toContain('at the current head');

    // No policy: a disabled project renders nothing for details and the notice for full.
    stubFetch(projectView(readyView([passed]), false));
    const details = render(<AcceptancePanel issueId="PAN-1" variant="details" />);
    const full = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    expect(await within(full.container).findByTestId('acceptance-disabled')).toBeTruthy();
    expect(full.container.textContent).toContain('enabled: true');
    expect(details.container.innerHTML).toBe('');

    // An unauthorized viewer sees the denied state.
    stubFetch(new Response('{}', { status: 403 }));
    const denied = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    expect(await within(denied.container).findByTestId('acceptance-denied')).toBeTruthy();

    // Keyboard use: Tab reaches the header, Enter expands it.
    cleanup();
    const user = userEvent.setup();
    stubFetch(projectView(readyView([passed, failed])));
    const keyboard = render(<AcceptancePanel issueId="PAN-1" variant="details" />);
    const toggle = await within(keyboard.container).findByTestId('acceptance-toggle');
    expect(toggle.textContent).toBe('Acceptance · 1 passed · 1 failed');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.tab();
    expect(document.activeElement).toBe(toggle);
    await user.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const observation = within(keyboard.container).getByTestId('acceptance-observation');
    expect(observation.textContent).toContain('1 run(s), 0 rejected');
    expect(observation.textContent).toContain('2 run(s), 0 rejected');
    expect(observation.textContent).toContain('not met');

    // Expired evidence and a failed replay, and no Replay on a stale row.
    cleanup();
    stubFetch(projectView(readyView([failed, stale])), (url, init) => {
      if (url.includes('/evidence?name=evaluator.log')) return Response.json({ reason: 'evidence-missing' }, { status: 404 });
      if (init?.method === 'POST') return Response.json({ status: 'refused', reason: 'not-replayable' }, { status: 409 });
      return undefined;
    });
    const actions = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    const [failedRow, staleRow2] = await within(actions.container).findAllByTestId('acceptance-criterion');
    expect(within(staleRow2).queryByTestId('acceptance-replay')).toBeNull();
    await user.click(within(failedRow).getByTestId('acceptance-evidence'));
    expect((await within(failedRow).findByTestId('acceptance-evidence-error')).textContent).toBe('This evidence file is no longer available.');
    await user.click(within(failedRow).getByTestId('acceptance-replay'));
    expect((await within(failedRow).findByTestId('acceptance-replay-state')).textContent).toBe('Replay refused: not-replayable');
  });

  it('results preserves state on refusal or retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const job = (status: 'running' | 'recorded') => ({
        replayOf: failed.receipt?.evaluationId ?? '',
        issueId: 'PAN-1',
        criterion: { itemId: 'intake', subItemId: 'intake.ac2' },
        key: 'k',
        status,
        startedAt: '2026-12-14T10:00:00.000Z',
        finishedAt: status === 'running' ? null : '2026-12-14T10:01:00.000Z',
        evaluationId: status === 'running' ? null : '33333333-3333-4333-8333-333333333333',
        outcome: status === 'running' ? null : ('pass' as const),
        reason: null,
        detail: null,
      });
      const newer = criterion({
        subItemId: 'intake.ac2',
        title: 'Retries once',
        scenarioId: 'retry-once',
        status: 'passed',
        receipt: receipt({ evaluationId: '33333333-3333-4333-8333-333333333333', replayOf: failed.receipt?.evaluationId ?? null, finishedAt: '2026-12-14T10:01:00.000Z' }),
        receiptCount: 2,
      });
      let server: AcceptanceIssueView = readyView([failed]);
      const postAnswers: Response[] = [
        Response.json({ status: 'refused', reason: 'in-flight' }, { status: 409 }),
        Response.json({ status: 'started' }, { status: 202 }),
        Response.json({ status: 'started' }, { status: 202 }),
      ];
      const fetchMock = stubFetch(
        async () => projectView(server),
        (_url, init) => (init?.method === 'POST' ? postAnswers.shift() : undefined),
      );
      const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
      const searchBefore = window.location.search;

      render(<AcceptancePanel issueId="PAN-1" variant="full" />);
      const row = await screen.findByTestId('acceptance-criterion');
      const replay = within(row).getByTestId('acceptance-replay');

      // A 409 in-flight answer leaves status, receipt and focus unchanged.
      replay.focus();
      await user.keyboard('{Enter}');
      expect((await within(row).findByTestId('acceptance-replay-state')).textContent).toBe('Replay refused: in-flight');
      expect(row.getAttribute('data-status')).toBe('failed');
      expect(within(row).getByTestId('acceptance-evaluation').textContent).toContain('1 evaluation on record');
      expect(document.activeElement).toBe(replay);
      expect(posts()).toHaveLength(1);

      // Started: the read now shows a running job; pressing again while it runs sends nothing.
      server = { ...readyView([failed]), replays: [job('running')] } as AcceptanceIssueView;
      await user.click(replay);
      expect((await within(row).findByTestId('acceptance-replay-state')).textContent).toBe('Replay running…');
      expect(replay.getAttribute('aria-disabled')).toBe('true');
      await user.click(replay);
      await user.click(replay);
      expect(posts()).toHaveLength(2);

      // The job records a newer receipt; the 5 s poll picks it up.
      server = { ...readyView([newer]), replays: [job('recorded')] } as AcceptanceIssueView;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(row.getAttribute('data-status')).toBe('passed'));
      expect(within(row).getByTestId('acceptance-replay-state').textContent).toBe('Replay recorded pass');
      expect(within(row).getByTestId('acceptance-evaluation').textContent).toContain('2 evaluations on record');
      expect(screen.getByTestId('acceptance-criterion')).toBe(row);

      // A second replay after the job is recorded sends a second accepted POST.
      await user.click(within(row).getByTestId('acceptance-replay'));
      expect(posts()).toHaveLength(3);
      expect(posts()[2]?.[0]).toBe('/api/projects/proj/acceptance/PAN-1/33333333-3333-4333-8333-333333333333/replay');
      expect((posts()[2]?.[1] as RequestInit).body).toBe('{}');
      expect(window.location.search).toBe(searchBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('panel-actions.ac3: a disabled project renders nothing and sends no POST or evidence fetch', async () => {
    const fetchMock = stubFetch(projectView(readyView([failed]), false));
    const { container } = render(<AcceptancePanel issueId="PAN-1" variant="details" />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/projects/proj/acceptance'))).toBe(true));
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
    const urls = fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`);
    expect(urls.filter((u) => u.startsWith('POST') || u.includes('/evidence'))).toEqual([]);
  });

  it('panel-actions.ac4: a merged issue with no head offers Replay on a head-unknown row', async () => {
    const noHead = criterion({ status: 'unavailable', reason: 'head-unknown' });
    const fetchMock = stubFetch(projectView({ ...readyView([noHead]), head: null } as AcceptanceIssueView), (_url, init) =>
      init?.method === 'POST' ? Response.json({ status: 'started' }, { status: 202 }) : undefined,
    );
    const user = userEvent.setup();
    render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    const row = await screen.findByTestId('acceptance-criterion');
    expect(row.textContent).toContain('not compared with a head');
    await user.click(within(row).getByTestId('acceptance-replay'));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toHaveLength(1));
  });

  it('shows evidence text inline and a denied message on 403', async () => {
    stubFetch(projectView(readyView([passed])), (url) => {
      if (url.endsWith('/evidence?name=evaluator.log')) return new Response('runner output', { status: 200 });
      return undefined;
    });
    const user = userEvent.setup();
    render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    const button = await screen.findByTestId('acceptance-evidence');
    await user.click(button);
    expect((await screen.findByTestId('acceptance-evidence-content')).textContent).toBe('runner output');
    expect(document.activeElement).toBe(button);
    await user.click(button);
    expect(screen.queryByTestId('acceptance-evidence-content')).toBeNull();

    cleanup();
    stubFetch(projectView(readyView([passed])), (url) => (url.includes('/evidence?') ? new Response('{}', { status: 403 }) : undefined));
    render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    await user.click(await screen.findByTestId('acceptance-evidence'));
    expect((await screen.findByTestId('acceptance-evidence-error')).textContent).toBe('You do not have access to this evidence.');
  });

  it('panel.ac1: a stale row shows the old and current commits and no passed text', () => {
    render(<AcceptanceSummary view={readyView([stale])} projectKey="proj" variant="full" />);
    const row = screen.getByTestId('acceptance-criterion');
    expect(row.getAttribute('data-status')).toBe('stale');
    expect(row.textContent).toMatch(/Results are for 1a2b3c4d; the current head is 9f8e7d6c\./);
    expect(row.textContent).not.toMatch(/passed/);
  });

  it('panel.ac2: loading, empty, denied and disabled states', async () => {
    const pending: Array<(value: Response) => void> = [];
    stubFetch(() => new Promise<Response>((resolve) => { pending.push(resolve); }));
    const fullPending = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    const detailsPending = render(<AcceptancePanel issueId="PAN-1" variant="details" />);
    expect(await within(fullPending.container).findByTestId('acceptance-loading')).toBeTruthy();
    expect(detailsPending.container.innerHTML).toBe('');
    await waitFor(() => expect(pending).toHaveLength(2));
    for (const resolve of pending) resolve(projectView(readyView([])));
    expect(await within(fullPending.container).findByTestId('acceptance-empty')).toBeTruthy();

    stubFetch(Response.json({ exists: false }));
    const stubbedFull = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    const stubbedDetails = render(<AcceptancePanel issueId="PAN-1" variant="details" />);
    expect(await within(stubbedFull.container).findByTestId('acceptance-disabled')).toBeTruthy();
    expect(stubbedDetails.container.innerHTML).toBe('');

    stubFetch(new Response('{}', { status: 401 }));
    const unauthenticated = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    expect(await within(unauthenticated.container).findByTestId('acceptance-denied')).toBeTruthy();
  });

  it('panel.ac3: a failed observation renders both strings and not met; the toggle never reaches the row', async () => {
    const onMouseDown = vi.fn();
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <div onMouseDown={onMouseDown} onClick={onClick}>
        <AcceptanceSummary view={readyView([failed])} projectKey="proj" variant="row" />
      </div>,
    );
    await user.click(screen.getByTestId('acceptance-toggle'));
    const observation = screen.getByTestId('acceptance-observation');
    expect(observation.textContent).toBe('runs · expected 1 run(s), 0 rejected · actual 2 run(s), 0 rejected · ✗ not met');
    expect(onMouseDown).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
  });

  it('panel.ac4: the details header lists only non-zero counts and Enter toggles it', async () => {
    stubFetch(projectView(readyView([passed, stale])));
    const onOpenAcceptance = vi.fn();
    const user = userEvent.setup();
    render(<AcceptancePanel issueId="PAN-1" variant="details" onOpenAcceptance={onOpenAcceptance} />);
    const toggle = await screen.findByTestId('acceptance-toggle');
    expect(screen.getByTestId('drawer-details-acceptance')).toBeTruthy();
    expect(toggle.textContent).toBe('Acceptance · 1 passed · 1 stale');
    await user.tab();
    expect(document.activeElement).toBe(toggle);
    await user.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{Enter}');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(screen.getByTestId('drawer-details-open-acceptance'));
    expect(onOpenAcceptance).toHaveBeenCalledTimes(1);
  });

  it('labels a receipt with no known head and shows an unavailable issue', async () => {
    const noHead = criterion({ status: 'unavailable', reason: 'head-unknown' });
    render(<AcceptanceSummary view={{ ...readyView([noHead]), head: null }} projectKey="proj" variant="full" />);
    expect(screen.getByTestId('acceptance-criterion').textContent).toContain('not compared with a head');

    stubFetch(Response.json({ projectKey: 'proj', enabled: true, issues: { 'PAN-1': { issueId: 'PAN-1', status: 'unavailable', reason: 'no-plan' } } }));
    const { container } = render(<AcceptancePanel issueId="PAN-1" variant="full" />);
    await waitFor(() => expect(within(container).getByTestId('acceptance-unavailable').textContent).toContain('no-plan'));
  });
});
