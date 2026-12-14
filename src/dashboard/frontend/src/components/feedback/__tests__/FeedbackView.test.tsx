/**
 * PAN-6522: the Work view Feedback and its proposal cards (D-20, D-21).
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import { FeedbackView } from '../FeedbackView';
import type { FeedbackItem, FeedbackProjectView, FeedbackProposal } from '../feedbackApi';

const P1 = '00000000-0000-4000-8000-000000000001';
const P2 = '00000000-0000-4000-8000-000000000002';
const P3 = '00000000-0000-4000-8000-000000000003';

function item(id: string, over: Partial<FeedbackItem> = {}): FeedbackItem {
  return {
    id,
    sourceId: 'support-export',
    externalId: `ext-${id}`,
    url: null,
    receivedAt: '2026-12-01T10:00:00.000Z',
    importedAt: '2026-12-02T10:00:00.000Z',
    importedBy: 'operator',
    consent: { basis: 'customer-agreed', recordedAt: '2026-12-02T10:00:00.000Z', recordedBy: 'operator' },
    excerpt: `Excerpt ${id}`,
    purgedAt: null,
    purgedBy: null,
    ...over,
  };
}

function proposal(id: string, over: Partial<FeedbackProposal> = {}): FeedbackProposal {
  return {
    id,
    status: 'open',
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    conversion: null,
    dismissal: null,
    title: `Title ${id.slice(-1)}`,
    items: [item(`${id}-a`)],
    uncertain: false,
    ...over,
  };
}

function view(proposals: FeedbackProposal[]): FeedbackProjectView {
  return {
    projectKey: 'demo',
    enabled: true,
    tracker: 'github',
    sources: [],
    proposals,
    counts: { open: proposals.filter((p) => p.status === 'open').length, converted: 0, dismissed: 0, items: 0 },
  };
}

interface Call { url: string; method: string; body: unknown }

/** A fetch stub: `read` answers GET /feedback; `post` answers every POST. */
function stubFetch(read: () => Promise<Response> | Response, post: (call: Call) => Promise<Response> | Response = () => json({ status: 'ok' })) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const call = { url, method, body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (url === '/api/projects/feedback-enabled') return json({ projects: [{ projectKey: 'demo', name: 'Demo' }] });
    if (method === 'POST') return post(call);
    return read();
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, posts: () => calls.filter((call) => call.method === 'POST'), reads: () => calls.filter((call) => call.method === 'GET' && call.url === '/api/projects/demo/feedback') };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return rtlRender(ui, { wrapper });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/work/feedback?project=demo');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('FeedbackView states', () => {
  it('shows loading while the read is pending', () => {
    stubFetch(() => new Promise<Response>(() => undefined));
    render(<FeedbackView project="demo" query="" />);
    expect(screen.getByTestId('feedback-loading').textContent).toBe('Loading customer feedback…');
  });

  it('shows the empty state', async () => {
    stubFetch(() => json(view([])));
    render(<FeedbackView project="demo" query="" />);
    expect((await screen.findByTestId('feedback-empty')).textContent).toContain('No feedback yet.');
  });

  it('shows denied for 403', async () => {
    stubFetch(() => json({ error: 'forbidden' }, 403));
    render(<FeedbackView project="demo" query="" />);
    expect((await screen.findByTestId('feedback-denied')).textContent).toBe('You do not have access to customer feedback for this project.');
  });

  it('shows an error with Retry for 500 and reads again on Retry', async () => {
    const stub = stubFetch(() => json({ error: 'feedback-failed' }, 500));
    render(<FeedbackView project="demo" query="" />);
    const error = await screen.findByTestId('feedback-error');
    expect(error.textContent).toContain('Customer feedback could not be loaded.');
    await userEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(stub.reads()).toHaveLength(2));
  });

  it('keeps a project named "enabled" apart from the enabled-project list', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/projects/feedback-enabled') return json({ projects: [{ projectKey: 'enabled', name: 'Enabled' }] });
      if (url === '/api/projects/enabled/feedback') return json({ ...view([]), projectKey: 'enabled' });
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { rerender } = rtlRender(<FeedbackView project={null} query="" />, { wrapper });
    await screen.findByRole('button', { name: 'Enabled' });
    rerender(<FeedbackView project="enabled" query="" />);
    expect(await screen.findByTestId('feedback-empty')).toBeTruthy();
  });

  it('shows the disabled panel with the snippet', async () => {
    stubFetch(() => json({ projectKey: 'demo', enabled: false }));
    render(<FeedbackView project="demo" query="" />);
    expect((await screen.findByTestId('feedback-disabled')).textContent).toContain('enabled: true');
  });

  it('asks for a project and sets it from a button', async () => {
    stubFetch(() => json(view([])));
    render(<FeedbackView project={null} query="" />);
    expect(screen.getByTestId('feedback-choose-project').textContent).toContain('Choose a project to review its customer feedback.');
    await userEvent.click(await screen.findByRole('button', { name: 'Demo' }));
    expect(new URLSearchParams(window.location.search).get('project')).toBe('demo');
  });
});

describe('FeedbackView intake toggle', () => {
  it('opens the Add feedback panel from the header, also when empty', async () => {
    stubFetch(() => json(view([])));
    render(<FeedbackView project="demo" query="" />);
    await screen.findByTestId('feedback-empty');
    expect(screen.queryByTestId('feedback-add-panel')).toBeNull();
    await userEvent.click(screen.getByTestId('feedback-add-toggle'));
    expect(screen.getByTestId('feedback-add-panel')).toBeTruthy();
    expect(screen.getByTestId('feedback-add-toggle').getAttribute('aria-expanded')).toBe('true');
  });
});

describe('FeedbackView proposals', () => {
  it('renders an excerpt as text and shows the provenance line', async () => {
    const xss = '<img src=x onerror=alert(1)>';
    stubFetch(() => json(view([proposal(P1, { items: [item('x', { excerpt: xss, externalId: 'T-42', url: 'javascript:alert(1)' })] })])));
    const { container } = render(<FeedbackView project="demo" query="" />);
    await userEvent.click(await screen.findByTestId('feedback-proposal-toggle'));
    expect(screen.getByTestId('feedback-excerpt').textContent).toBe(xss);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    const provenance = screen.getByTestId('feedback-provenance').textContent ?? '';
    expect(provenance).toContain('support-export · T-42');
    expect(provenance).toContain('consent: customer-agreed');
    expect(provenance).toContain(`recorded ${new Date('2026-12-02T10:00:00.000Z').toLocaleDateString()} by operator`);
  });

  it('orders open proposals by item count and filters by the search text', async () => {
    stubFetch(() => json(view([
      proposal(P1, { title: 'Small', items: [item('a')] }),
      proposal(P2, { title: 'Large', items: [item('b'), item('c')] }),
      proposal(P3, { title: 'Done', status: 'converted', items: [item('d', { excerpt: 'csv export' })] }),
    ])));
    const { rerender } = render(<FeedbackView project="demo" query="" />);
    await screen.findAllByTestId('feedback-proposal');
    const open = screen.getAllByTestId('feedback-proposal').map((card) => card.getAttribute('data-proposal-id'));
    expect(open.slice(0, 2)).toEqual([P2, P1]);
    expect(screen.getByTestId('feedback-section-converted').hasAttribute('open')).toBe(false);
    rerender(<FeedbackView project="demo" query="CSV" />);
    expect(screen.getAllByTestId('feedback-proposal').map((card) => card.getAttribute('data-proposal-id'))).toEqual([P3]);
  });

  it('splits exactly the checked items', async () => {
    const stub = stubFetch(() => json(view([proposal(P1, { items: [item('a'), item('b'), item('c')] })])));
    render(<FeedbackView project="demo" query="" />);
    await userEvent.click(await screen.findByTestId('feedback-proposal-toggle'));
    const split = screen.getByRole('button', { name: 'Split selected' });
    expect((split as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select ext-a' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select ext-c' }));
    await userEvent.click(split);
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toEqual({ url: `/api/projects/demo/feedback/proposals/${P1}/split`, method: 'POST', body: { itemIds: ['a', 'c'] } });
  });

  it('dismisses with the typed reason', async () => {
    const stub = stubFetch(() => json(view([proposal(P1)])));
    render(<FeedbackView project="demo" query="" />);
    await userEvent.click(await screen.findByTestId('feedback-proposal-toggle'));
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Reason (optional)' }), 'Already planned');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm dismiss' }));
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toMatchObject({ url: `/api/projects/demo/feedback/proposals/${P1}/dismiss`, body: { reason: 'Already planned' } });
  });

  it('creates an issue with the edited title and sends one POST while it runs', async () => {
    let release: (response: Response) => void = () => undefined;
    let converted = false;
    const created = { issueId: 'DEMO-7', ref: '#7', url: 'https://x.test/7', title: 'CSV export fails', tracker: 'github' as const };
    const stub = stubFetch(
      () => json(view([proposal(P1, converted
        ? { title: 'CSV export fails', status: 'converted', conversion: { state: 'created', attempt: 1, createdAt: '2026-12-03T10:00:00.000Z', by: 'operator', recovered: false, issue: created } }
        : { title: 'Export broken' })])),
      () => new Promise<Response>((resolve) => { release = resolve; }),
    );
    render(<FeedbackView project="demo" query="" />);
    await userEvent.click(await screen.findByTestId('feedback-proposal-toggle'));
    await userEvent.click(screen.getByRole('button', { name: 'Create issue' }));
    const input = screen.getByRole('textbox', { name: 'Issue title' });
    expect((input as HTMLInputElement).value).toBe('Export broken');
    await userEvent.clear(input);
    await userEvent.type(input, 'CSV export fails');
    const confirm = screen.getByRole('button', { name: 'Create issue in GitHub' });
    await userEvent.click(confirm);
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(true));
    await userEvent.click(confirm);
    expect(stub.posts()).toHaveLength(1);
    expect(stub.posts()[0]).toMatchObject({ url: `/api/projects/demo/feedback/proposals/${P1}/approve`, body: { title: 'CSV export fails' } });
    converted = true;
    release(json({ status: 'converted', created: true, issue: created }));
    await waitFor(() => expect(stub.reads().length).toBeGreaterThanOrEqual(2));
    // The converted proposal stays first and expanded, outside the collapsed Converted list.
    const card = (await screen.findAllByTestId('feedback-proposal'))[0] as HTMLElement;
    expect(card.getAttribute('data-highlighted')).toBe('true');
    expect(within(card).getByTestId('feedback-converted').textContent).toContain('Created DEMO-7');
  });

  it('shows the tracker refusal reason after a definitive failure', async () => {
    stubFetch(
      () => json(view([proposal(P1)])),
      () => json({ status: 'error', reason: 'tracker-refused', detail: 'Validation Failed' }, 502),
    );
    render(<FeedbackView project="demo" query="" />);
    await userEvent.click(await screen.findByTestId('feedback-proposal-toggle'));
    await userEvent.click(screen.getByRole('button', { name: 'Create issue' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create issue in GitHub' }));
    expect((await screen.findByTestId('feedback-message')).textContent).toBe('The tracker refused the issue: Validation Failed');
  });

  it('offers Create anyway for an uncertain conversion', async () => {
    const stub = stubFetch(() => json(view([proposal(P1, {
      uncertain: true,
      conversion: { state: 'failed', attempt: 1, failedAt: '2026-12-03T10:00:00.000Z', by: 'operator', definitive: false, error: 'timeout' },
    })])));
    render(<FeedbackView project="demo" query="" />);
    await userEvent.click(await screen.findByTestId('feedback-proposal-toggle'));
    expect(screen.getByTestId('feedback-uncertain').textContent).toContain('Overdeck could not confirm whether the earlier attempt created an issue.');
    expect(screen.queryByRole('button', { name: 'Create issue' })).toBeNull();
    await userEvent.click(screen.getByRole('checkbox', { name: `Select ext-${P1}-a` }));
    expect((screen.getByRole('button', { name: 'Split selected' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Create anyway' }));
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toMatchObject({ body: { confirmRetry: true } });
  });

  it('puts the proposal converted into the URL issue first and lets the keyboard expand cards', async () => {
    window.history.replaceState(null, '', '/work/feedback?project=demo&issue=PAN-9');
    stubFetch(() => json(view([
      proposal(P1, { title: 'Open one', items: [item('a'), item('b')] }),
      proposal(P2, {
        title: 'Converted one',
        status: 'converted',
        conversion: { state: 'created', attempt: 1, createdAt: '2026-12-03T10:00:00.000Z', by: 'operator', recovered: false, issue: { issueId: 'PAN-9', ref: '#9', url: 'https://x.test/9', title: 'Converted one', tracker: 'github' } },
      }),
    ])));
    render(<FeedbackView project="demo" query="" />);
    const cards = await screen.findAllByTestId('feedback-proposal');
    expect(cards[0]?.getAttribute('data-proposal-id')).toBe(P2);
    expect(cards[0]?.getAttribute('data-highlighted')).toBe('true');
    expect(within(cards[0] as HTMLElement).getByTestId('feedback-converted').textContent).toContain('Created PAN-9');

    const toggles = screen.getAllByTestId('feedback-proposal-toggle');
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByTestId('feedback-add-toggle'));
    await userEvent.tab();
    expect(document.activeElement).toBe(toggles[0]);
    expect(toggles[0]?.getAttribute('aria-expanded')).toBe('true');
    await userEvent.keyboard('{Enter}');
    expect(toggles[0]?.getAttribute('aria-expanded')).toBe('false');
  });
});
