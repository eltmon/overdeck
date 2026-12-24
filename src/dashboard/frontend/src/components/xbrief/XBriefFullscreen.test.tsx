import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspacePlanQuery } from '../CommandDeck/ZoneCOverviewTabs/queries';
import { useDashboardStore } from '../../lib/store';
import { DrawerPlanPanel } from '../drawer/DrawerSecondaryPanels';
import { XBriefFullscreen } from './XBriefFullscreen';
import type { XBriefDocument, XBriefInspectionPolicy } from './types';

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

// Load the lazy chunks up front, so the first test does not wait for them on a busy machine.
await import('./document/DashboardDocument');

vi.mock('../CommandDeck/ZoneCOverviewTabs/queries', () => ({
  useWorkspacePlanQuery: vi.fn(),
}));

vi.mock('./XBriefViewer', () => ({
  XBriefViewer: ({ doc, activeTab, showTabBar, onInspectionPolicyChange }: {
    doc: XBriefDocument | null;
    activeTab?: string;
    showTabBar?: boolean;
    onInspectionPolicyChange?: (policy: XBriefInspectionPolicy) => void;
  }) => (
    <div
      data-testid="xbrief-viewer"
      data-plan-id={doc?.plan.id ?? ''}
      data-active-tab={activeTab}
      data-show-tab-bar={String(showTabBar)}
    >
      <button type="button" onClick={() => onInspectionPolicyChange?.('never')}>
        Disable inspection
      </button>
    </div>
  ),
}));

const doc: XBriefDocument = {
  xBRIEFInfo: {
    version: '0.8',
    created: '2026-07-28T00:00:00Z',
  },
  plan: {
    id: 'pan-3231',
    title: 'Artifact viewers',
    status: 'running',
    items: [
      { id: 'done', title: 'Done', status: 'completed' },
      { id: 'running', title: 'Running', status: 'running' },
      { id: 'ready', title: 'Ready', status: 'pending' },
      { id: 'waiting', title: 'Waiting', status: 'pending' },
    ],
    edges: [{ from: 'running', to: 'waiting', type: 'blocks' }],
  },
};

function installPlanQuery(data: XBriefDocument | null = doc) {
  vi.mocked(useWorkspacePlanQuery).mockReturnValue({
    data,
    isLoading: false,
    isError: false,
  } as ReturnType<typeof useWorkspacePlanQuery>);
}

function renderViewer(queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})) {
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return {
    queryClient,
    ...render(<XBriefFullscreen />, { wrapper: Wrapper }),
  };
}

beforeEach(() => {
  useDashboardStore.setState({ xbriefViewerIssueId: null });
  installPlanQuery();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('XBriefFullscreen', () => {
  it('opens an isolated copy of the saved file and returns without mutating the live plan', async () => {
    const fetchFile = vi.fn(async () => Response.json({ source: JSON.stringify(doc) }));
    vi.stubGlobal('fetch', fetchFile);
    useDashboardStore.getState().openXbriefViewer('PAN-3231');
    renderViewer();
    fireEvent.click(screen.getByRole('button', { name: 'Edit a copy' }));
    const host = await screen.findByRole('dialog', { name: 'PAN-3231 xBRIEF editor' });
    await waitFor(() => expect(host.shadowRoot?.textContent).toContain('Editing a copy'));
    expect(fetchFile).toHaveBeenCalledWith('/api/workspaces/PAN-3231/plan?source=file', expect.anything());
    fireEvent.click(host.shadowRoot!.querySelector('button[aria-label="Close document"]')!);
    expect(screen.getByTestId('xbrief-viewer')).toHaveAttribute('data-plan-id', 'pan-3231');
    expect(fetchFile).toHaveBeenCalledTimes(1);
  });

  it('returns from the editor on Escape without closing the plan', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ source: JSON.stringify(doc) })));
    useDashboardStore.getState().openXbriefViewer('PAN-3231');
    renderViewer();
    fireEvent.click(screen.getByRole('button', { name: 'Edit a copy' }));
    const host = await screen.findByRole('dialog', { name: 'PAN-3231 xBRIEF editor' });
    await waitFor(() => expect(host.shadowRoot?.textContent).toContain('Editing a copy'));
    fireEvent.keyDown(host, { key: 'Escape' });
    expect(await screen.findByTestId('xbrief-viewer')).toBeInTheDocument();
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBe('PAN-3231');
  });

  describe('the live plan in its own window (PAN-7200)', () => {
    const opened = (open: { mock: { calls: unknown[][] } }) => {
      const { searchParams } = new URL(String(open.mock.calls[0]![0]), 'http://localhost');
      return { plan: JSON.parse(searchParams.get('plan')!), place: JSON.parse(searchParams.get('place') ?? 'null') };
    };
    const windowButton = () => screen.queryByRole('button', { name: 'Open in its own window' });
    const live = { issue: 'PAN-3231', view: 'live' };

    it('opens from full screen, at the map from the DAG tab, and closes full screen', () => {
      const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
      useDashboardStore.getState().openXbriefViewer('PAN-3231');
      renderViewer();
      fireEvent.click(windowButton()!);
      expect(opened(open)).toEqual({ plan: live, place: null });
      expect(useDashboardStore.getState().xbriefViewerIssueId).toBeNull();

      open.mockClear();
      act(() => useDashboardStore.getState().openXbriefViewer('PAN-3231'));
      fireEvent.click(screen.getByRole('tab', { name: 'DAG' }));
      fireEvent.click(windowButton()!);
      expect(opened(open)).toMatchObject({ plan: live, place: { page: 'map' } });
      open.mockRestore();
    });

    it('stays in full screen when the browser blocks the window, and has no button without a plan', () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      useDashboardStore.getState().openXbriefViewer('PAN-3231');
      renderViewer();
      fireEvent.click(windowButton()!);
      expect(useDashboardStore.getState().xbriefViewerIssueId).toBe('PAN-3231');
      cleanup();
      installPlanQuery(null);
      renderViewer();
      expect(windowButton()).toBeNull();
      open.mockRestore();
    });

    it('opens at the map from the Plan tab, once the plan is loaded', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(doc)));
      render(
        <QueryClientProvider client={new QueryClient()}>
          <DrawerPlanPanel issueId="PAN-3231" />
        </QueryClientProvider>,
      );
      expect(windowButton()).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: 'Open in its own window' }));
      expect(opened(open)).toMatchObject({ plan: live, place: { page: 'map' } });
      open.mockRestore();
    });
  });

  describe('Edit a copy in its own window (PAN-7200)', () => {
    async function openCopy() {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ source: JSON.stringify(doc) })));
      useDashboardStore.getState().openXbriefViewer('PAN-3231');
      renderViewer();
      fireEvent.click(screen.getByRole('button', { name: 'Edit a copy' }));
      const host = await screen.findByRole('dialog', { name: 'PAN-3231 xBRIEF editor' });
      await waitFor(() => expect(host.shadowRoot?.querySelector('h1')).toBeTruthy());
      return within(host.shadowRoot as unknown as HTMLElement);
    }

    it('opens the copy editor and closes full screen', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
      const copy = await openCopy();
      fireEvent.click(copy.getByRole('button', { name: 'Open in its own window' }));
      const { searchParams } = new URL(String(open.mock.calls[0]![0]), 'http://localhost');
      expect(JSON.parse(searchParams.get('plan')!)).toEqual({ issue: 'PAN-3231', view: 'copy' });
      expect(useDashboardStore.getState().xbriefViewerIssueId).toBeNull();
      // The next plan opens in full screen, not in the editor.
      act(() => useDashboardStore.getState().openXbriefViewer('PAN-3231'));
      expect(screen.getByTestId('xbrief-viewer')).toBeInTheDocument();
      open.mockRestore();
    });

    it('opens nothing over an edited copy, and keeps the edit', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
      const copy = await openCopy();
      fireEvent.click(copy.getByRole('button', { name: 'Edit item' }));
      fireEvent.change(copy.getByLabelText('Title'), { target: { value: 'Mine' } });
      fireEvent.click(copy.getByRole('button', { name: 'Apply changes' }));
      fireEvent.click(copy.getByRole('button', { name: 'Open in its own window' }));
      expect(open).not.toHaveBeenCalled();
      expect(toastMock.error).toHaveBeenCalledWith(
        'Export your edited copy, or choose Review edits and Reset draft, before opening it in a new window.',
      );
      expect(copy.getByRole('heading', { level: 1 })).toHaveTextContent('Mine');
      open.mockRestore();
    });
  });

  it('renders the shared List, DAG, and Raw viewer in a focused modal dialog', () => {
    useDashboardStore.getState().openXbriefViewer('PAN-3231');

    renderViewer();

    const dialog = screen.getByRole('dialog', { name: 'PAN-3231 Artifact viewers' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveFocus();
    expect(screen.getByText('xBRIEF · active plan')).toBeInTheDocument();
    expect(screen.getByText('PAN-3231')).toBeInTheDocument();
    expect(screen.getByText('Artifact viewers')).toBeInTheDocument();
    expect(screen.getByTestId('xbrief-viewer')).toHaveAttribute('data-plan-id', 'pan-3231');
    expect(screen.getByTestId('xbrief-viewer')).toHaveAttribute('data-show-tab-bar', 'false');
    expect(screen.getByRole('tab', { name: 'List' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'DAG' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Raw' })).toBeInTheDocument();
    expect(screen.getByText('1 / 4')).toBeInTheDocument();
    expect(screen.getByText(/happening now/)).toHaveTextContent('1 happening now');
    expect(screen.getByText(/ready/)).toHaveTextContent('1 ready');
    expect(screen.getByText(/waiting on edges/)).toHaveTextContent('1 waiting on edges');
    expect(screen.getByText(/execution lanes/)).toHaveTextContent('2 execution lanes');
    expect(screen.getByText('esc')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'DAG' }));
    expect(screen.getByTestId('xbrief-viewer')).toHaveAttribute('data-active-tab', 'dag');
    expect(useWorkspacePlanQuery).toHaveBeenCalledWith('PAN-3231', { enabled: true });
  });

  it('closes from Escape and the scrim but not from clicks inside the panel', () => {
    useDashboardStore.getState().openXbriefViewer('PAN-3231');
    const firstRender = renderViewer();

    fireEvent.click(screen.getByRole('dialog', { name: 'PAN-3231 Artifact viewers' }));
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBe('PAN-3231');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBeNull();

    firstRender.unmount();
    useDashboardStore.getState().openXbriefViewer('PAN-3231');
    renderViewer();
    fireEvent.click(screen.getByTestId('xbrief-fullscreen-scrim'));
    expect(useDashboardStore.getState().xbriefViewerIssueId).toBeNull();
  });

  it('writes inspection-policy updates into the canonical workspace-plan cache key', async () => {
    const updated = {
      ...doc,
      xBRIEFInfo: { ...doc.xBRIEFInfo, inspectionPolicy: 'never' as const },
    };
    const fetchMock = vi.fn(async () => Response.json(updated));
    vi.stubGlobal('fetch', fetchMock);
    useDashboardStore.getState().openXbriefViewer('PAN-3231');
    const { queryClient } = renderViewer();

    fireEvent.click(screen.getByRole('button', { name: 'Disable inspection' }));

    await waitFor(() => {
      expect(queryClient.getQueryData(['workspace-plan', 'PAN-3231'])).toEqual(updated);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/PAN-3231/plan/inspection-policy',
      expect.objectContaining({ method: 'PATCH' }),
    );
  });
});
