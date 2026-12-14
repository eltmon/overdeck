/**
 * PAN-6522: the Add feedback panel (D-22).
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import { AddFeedbackPanel } from '../AddFeedbackPanel';
import type { FeedbackSource, PreviewEntry } from '../feedbackApi';

function source(id: string, over: Partial<FeedbackSource> = {}): FeedbackSource {
  return { id, kind: 'file', label: id, configured: true, valid: true, error: null, consent: 'per-item', itemCount: 0, purgedCount: 0, ...over };
}

const manual = source('manual', { kind: 'manual', label: 'Manual', consent: 'customer-agreed' });

function entry(externalId: string, state: PreviewEntry['state']): PreviewEntry {
  return { externalId, excerpt: `Excerpt ${externalId}`, url: null, receivedAt: '2026-12-01T00:00:00.000Z', consent: state === 'no-consent' ? 'missing' : 'given', state };
}

interface Call { url: string; method: string; body: unknown }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    return answer(call);
  }));
  return { calls, posts: () => calls.filter((call) => call.method === 'POST') };
}

function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return rtlRender(ui, { wrapper });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AddFeedbackPanel', () => {
  it('keeps Add feedback disabled until consent is given, then posts once', async () => {
    const stub = stubFetch(() => json({ status: 'ok', itemId: 'i', duplicate: false, proposalId: 'p' }));
    render(<AddFeedbackPanel projectKey="demo" sources={[manual]} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Feedback text' }), 'Export fails');
    const add = screen.getByRole('button', { name: 'Add feedback' });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('checkbox', { name: /The customer agreed/ }));
    expect((add as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(add);
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toEqual({ url: '/api/projects/demo/feedback/manual', method: 'POST', body: { text: 'Export fails', consent: true } });
    expect((await screen.findByTestId('feedback-add-result')).textContent).toBe('Imported 1 · 0 duplicate(s) · 0 refused');
  });

  it('enables only new preview rows and imports exactly the selected IDs', async () => {
    const stub = stubFetch((call) => {
      if (call.method === 'GET') {
        return json({
          status: 'ok',
          entries: [entry('a', 'new'), entry('b', 'new'), entry('c', 'duplicate'), entry('d', 'purged'), entry('e', 'no-consent')],
          invalidLines: [3, 7],
          truncated: true,
        });
      }
      return json({ status: 'ok', imported: ['i-a'], duplicates: ['i-b'], refused: [] });
    });
    render(<AddFeedbackPanel projectKey="demo" sources={[manual, source('support-export'), source('broken', { valid: false })]} />);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['support-export']);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findAllByTestId('feedback-preview-entry');
    expect(stub.calls[0]?.url).toBe('/api/projects/demo/feedback/sources/support-export/preview');
    expect(screen.getByText('Skipped 2 unreadable line(s): 3, 7')).toBeTruthy();
    expect(screen.getByText('Showing the first 200 entries.')).toBeTruthy();
    const enabled = screen.getAllByTestId('feedback-preview-entry')
      .map((row) => within(row).getByRole('checkbox'))
      .filter((box) => !(box as HTMLInputElement).disabled)
      .map((box) => box.getAttribute('aria-label'));
    expect(enabled).toEqual(['Select a', 'Select b']);

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select a' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select b' }));
    await userEvent.click(screen.getByRole('button', { name: 'Import selected (2)' }));
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toEqual({ url: '/api/projects/demo/feedback/import', method: 'POST', body: { sourceId: 'support-export', externalIds: ['a', 'b'] } });
    expect((await screen.findByTestId('feedback-add-result')).textContent).toBe('Imported 1 · 1 duplicate(s) · 0 refused');
  });

  it('imports from the previewed source and locks the select while a request runs', async () => {
    let release: (response: Response) => void = () => undefined;
    const stub = stubFetch((call) => {
      if (call.method === 'GET') return json({ status: 'ok', entries: [entry('a', 'new')], invalidLines: [], truncated: false });
      return new Promise<Response>((resolve) => { release = resolve; }) as unknown as Response;
    });
    render(<AddFeedbackPanel projectKey="demo" sources={[source('support-export'), source('other-export')]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select a' }));
    await userEvent.click(screen.getByRole('button', { name: 'Import selected (1)' }));
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toMatchObject({ body: { sourceId: 'support-export', externalIds: ['a'] } });
    expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true);
    release(json({ status: 'ok', imported: ['i-a'], duplicates: [], refused: [] }));
    await waitFor(() => expect(stub.calls.filter((call) => call.method === 'GET')).toHaveLength(2));
    expect(stub.calls.at(-1)?.url).toBe('/api/projects/demo/feedback/sources/support-export/preview');
  });

  it('names the preview failure reason', async () => {
    stubFetch(() => json({ status: 'unavailable', reason: 'source-missing' }, 502));
    render(<AddFeedbackPanel projectKey="demo" sources={[source('support-export')]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect((await screen.findByTestId('feedback-preview-failed')).textContent).toBe('Preview failed: source-missing');
  });

  it('asks before removing source data and posts once', async () => {
    const stub = stubFetch(() => json({ status: 'ok', purged: 3, dismissedProposals: [] }));
    render(<AddFeedbackPanel projectKey="demo" sources={[manual, source('support-export', { itemCount: 3 })]} />);
    expect(screen.queryByTestId('feedback-purge-manual')).toBeNull();
    await userEvent.click(screen.getByTestId('feedback-purge-support-export'));
    expect(screen.getByText('This removes every stored excerpt from support-export. Created issues are not changed.')).toBeTruthy();
    expect(stub.posts()).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm remove' }));
    await waitFor(() => expect(stub.posts()).toHaveLength(1));
    expect(stub.posts()[0]).toMatchObject({ url: '/api/projects/demo/feedback/sources/support-export/purge', method: 'POST' });
    expect((await screen.findByTestId('feedback-add-result')).textContent).toBe('Removed 3 excerpt(s) from support-export.');
  });
});
