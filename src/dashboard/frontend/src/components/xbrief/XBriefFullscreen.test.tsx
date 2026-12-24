/** The full-screen plan viewer: an editable copy whose edits the Plan tab shows too (PAN-7198). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import { IssuePlanPanel } from './IssuePlanPanel';
import { XBriefFullscreen } from './XBriefFullscreen';
import { issueDraftKey, usePlanDrafts } from './planDrafts';

// Load the lazy chunk up front, so the first test does not wait for it on a busy machine.
await import('./IssuePlanDocument');

vi.mock('./IssueNoPlan', () => ({ IssueNoPlan: ({ issueId }: { issueId: string }) => <p>No plan for {issueId}</p> }));

const doc = {
  xBRIEFInfo: { version: '0.8' },
  plan: { title: 'Artifact viewers', status: 'running', items: [{ id: 'a', title: 'Item A', status: 'pending' }] },
};
const plan = () => Response.json({ source: JSON.stringify(doc), statuses: { a: 'completed' }, criticalPath: [] });

function open(answer: () => Response = plan, withTab = false) {
  const fetchPlan = vi.fn(async (_url: string) => answer());
  vi.stubGlobal('fetch', fetchPlan);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {withTab && <IssuePlanPanel issueId="PAN-3231" initialPage="plan" />}
      <XBriefFullscreen />
    </QueryClientProvider>,
  );
  act(() => useDashboardStore.getState().openXbriefViewer('PAN-3231'));
  return fetchPlan;
}

async function editor() {
  const host = await screen.findByRole('dialog', { name: 'PAN-3231 xBRIEF editor' });
  // The frame puts the viewer in its shadow root one render after the frame itself.
  const root = await waitFor(() => {
    const app = host.shadowRoot?.getElementById('app');
    expect(app?.querySelector('nav')).toBeInTheDocument();
    return app!;
  });
  return Object.assign(within(root), { host, root });
}
const openIssue = () => useDashboardStore.getState().xbriefViewerIssueId;

beforeEach(() => { useDashboardStore.setState({ xbriefViewerIssueId: null }); });
afterEach(() => {
  cleanup();
  usePlanDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
});

describe('XBriefFullscreen', () => {
  it('opens the plan for editing a copy, with its live statuses', async () => {
    const fetchPlan = open();
    const { host, root, getByRole } = await editor();
    expect(host).toHaveAttribute('aria-modal', 'true');
    expect(root).toHaveTextContent('Editing a copy · export to keep it');
    expect(root).toHaveTextContent('1 of 1 items complete');
    expect(getByRole('button', { name: 'Add work item' })).toBeInTheDocument();
    expect(getByRole('button', { name: 'Export copy' })).toBeInTheDocument();
    expect(fetchPlan).toHaveBeenCalledWith('/api/workspaces/PAN-3231/plan?source=file');
  });

  it('closes with edits without asking, keeps them, and the Plan tab shows them', async () => {
    const ask = vi.fn(() => false);
    open(plan, true);
    vi.stubGlobal('confirm', ask);
    const view = await editor();
    fireEvent.click(view.root.querySelector('nav .item')!);
    fireEvent.click(view.getByRole('button', { name: 'Edit item' }));
    fireEvent.change(view.getByLabelText('Title'), { target: { value: 'Mine' } });
    fireEvent.click(view.getByRole('button', { name: 'Apply changes' }));
    fireEvent.click(view.getByRole('button', { name: 'Close document' }));

    expect(ask).not.toHaveBeenCalled();
    expect(openIssue()).toBeNull();
    expect(usePlanDrafts.getState().drafts[issueDraftKey('PAN-3231')]).toBeDefined();
    const tab = screen.getByRole('region', { name: 'PAN-3231 plan' }).shadowRoot!;
    await waitFor(() => expect(tab.querySelector('nav .item')).toHaveTextContent('Mine'));

    act(() => useDashboardStore.getState().openXbriefViewer('PAN-3231'));
    expect((await editor()).root.querySelector('nav .item')).toHaveTextContent('Mine');
  });

  it('closes on Escape', async () => {
    open();
    const { host } = await editor();
    fireEvent.keyDown(host, { key: 'Escape' });
    expect(openIssue()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says why there is no plan, and closes from there', async () => {
    open(() => Response.json({}, { status: 404 }));
    expect(await screen.findByText('No plan for PAN-3231')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(openIssue()).toBeNull();
  });

  it('says that the plan cannot be read', async () => {
    open(() => Response.json({}, { status: 500 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load plan.');
  });
});
