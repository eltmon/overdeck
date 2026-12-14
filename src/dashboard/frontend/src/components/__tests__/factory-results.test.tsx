/**
 * PAN-6515: acceptance results in Work — the panel and its three variants.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

/** Stub fetch: the project resolver's two reads plus the acceptance read. */
function stubFetch(acceptance: AcceptanceAnswer) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/registered-projects') return Response.json([{ key: 'proj', name: 'proj', path: '/p', linearTeam: 'PAN' }]);
    if (url === '/api/conversations') return Response.json([]);
    if (url.startsWith('/api/projects/proj/acceptance')) return typeof acceptance === 'function' ? acceptance() : acceptance.clone();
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
