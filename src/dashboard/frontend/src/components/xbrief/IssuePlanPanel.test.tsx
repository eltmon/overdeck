/** PAN-7198: the plan of an issue inside the Plan tab. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import { IssuePlanPanel } from './IssuePlanPanel';
import { issueDraftKey, usePlanDrafts } from './planDrafts';

// Load the lazy chunk up front, so the first test does not wait for it on a busy machine.
await import('./IssuePlanDocument');

vi.mock('./IssueNoPlan', () => ({ IssueNoPlan: ({ issueId }: { issueId: string }) => <p>No plan for {issueId}</p> }));

const doc = (title: string) => ({ xBRIEFInfo: { version: '0.8' }, plan: { title: 'The plan', status: 'proposed', items: [{ id: 'a', title, status: 'pending' }] } });
const key = issueDraftKey('PAN-1');

function show(answer: () => Response) {
  vi.stubGlobal('fetch', vi.fn(async () => answer()));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <IssuePlanPanel issueId="PAN-1" initialPage="map" />
    </QueryClientProvider>,
  );
}
const plan = () => Response.json({ source: JSON.stringify(doc('Item A')), statuses: { a: 'completed' }, criticalPath: ['a'] });
const viewer = async () => (await screen.findByRole('region', { name: 'PAN-1 plan' })).shadowRoot!;

beforeEach(() => { useDashboardStore.setState({ xbriefViewerIssueId: null }); });
afterEach(() => {
  cleanup();
  usePlanDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
});

describe('IssuePlanPanel', () => {
  it('shows the plan read-only on the page it is given, with a button for full screen', async () => {
    show(plan);
    const root = await viewer();
    await waitFor(() => expect(root.querySelector('.mapwrap [data-node-id="a"]')).toHaveAttribute('data-status', 'done'));
    expect(root.querySelector('[aria-label="Add work item"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand xBRIEF full screen' }));
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBe('PAN-1');
  });

  it('shows the edits made in full screen, and discards them', async () => {
    usePlanDrafts.getState().keep(key, { doc: doc('Mine'), base: doc('Item A'), text: '', signature: '' });
    show(plan);
    const root = await viewer();
    await waitFor(() => expect(root.querySelector('nav .item')).toHaveTextContent('Mine'));
    expect(screen.getByText('This plan has edits that are not saved to its file.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard edits' }));
    expect(root.querySelector('nav .item')).toHaveTextContent('Item A');
    expect(usePlanDrafts.getState().drafts).toEqual({});
    expect(screen.queryByRole('button', { name: 'Discard edits' })).toBeNull();
  });

  it('says nothing about edits of another opened file', async () => {
    usePlanDrafts.getState().keep(key, { doc: doc('Other'), base: doc('Item A'), text: '', signature: '', copy: { name: 'o.json', base: doc('O') } });
    show(plan);
    await viewer();
    expect(screen.queryByRole('button', { name: 'Discard edits' })).toBeNull();
  });

  it('gives the reason when there is no plan, and an error when it cannot be read', async () => {
    show(() => Response.json({ error: 'No xBRIEF plan found' }, { status: 404 }));
    expect(await screen.findByText('No plan for PAN-1')).toBeInTheDocument();
    cleanup();
    show(() => Response.json({}, { status: 500 }));
    expect(await screen.findByText('Failed to load plan.')).toBeInTheDocument();
  });
});
