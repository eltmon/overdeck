/**
 * PAN-5293 WI-8: the left column's nav. Replaces the Sidebar nav cases.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../../lib/needsYouPush';
import { LeftNav } from '../LeftNav';
import { MORE_GROUPS } from '../navGroups';
import { isExperimentalTab } from '../../../lib/experimentalFeatures';
import { rememberWorkUrl } from '../../../lib/work/workRoute';
import { usePanesStore } from '../../../lib/panesStore';
import { useWorkDockStore } from '../../dock/workDockStore';
import type { Tab } from '../../Header';

let flywheelRunning = false;
vi.mock('../../../lib/flywheelApi', () => ({ useFlywheelRunning: () => flywheelRunning }));
let needsYouCount = 0;
vi.mock('../../../lib/selectors/needsYou', () => ({ useNeedsYouItems: () => Array.from({ length: needsYouCount }, (_, i) => ({ key: `k${i}` })) }));

let onTabChange: ReturnType<typeof vi.fn>;
let onOpenProjectHome: ReturnType<typeof vi.fn>;
let onOpenProjectDeck: ReturnType<typeof vi.fn>;

function renderNav({ selectedProject = 'overdeck', experimental = false, activeTab = 'home' as Tab, collapsed = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['settings', 'experimental-features'], experimental);
  return render(
    <QueryClientProvider client={client}>
      <LeftNav
        activeTab={activeTab}
        selectedProject={selectedProject}
        onTabChange={onTabChange}
        onOpenProjectHome={onOpenProjectHome}
        onOpenProjectDeck={onOpenProjectDeck}
        collapsed={collapsed}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  flywheelRunning = false;
  needsYouCount = 0;
  onTabChange = vi.fn();
  onOpenProjectHome = vi.fn();
  onOpenProjectDeck = vi.fn();
});

afterEach(() => {
  cleanup();
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} });
  useWorkDockStore.setState({ byDeck: {} });
  localStorage.clear();
});

describe('LeftNav (PAN-5293 F-D11)', () => {
  it('Project home calls onOpenProjectHome, and is hidden with no project', () => {
    const view = renderNav();
    fireEvent.click(screen.getByTestId('left-nav-project-home'));
    expect(onOpenProjectHome).toHaveBeenCalledTimes(1);
    view.unmount();

    renderNav({ selectedProject: null as unknown as string });
    expect(screen.queryByTestId('left-nav-project-home')).not.toBeInTheDocument();
  });

  it('hides Project home in the All projects deck (PAN-5343 H-D4)', () => {
    renderNav({ selectedProject: '__all-projects__' });
    expect(screen.queryByTestId('left-nav-project-home')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar-flywheel')).toBeInTheDocument();
  });

  it('Flywheel shows "running" only while a run is going', () => {
    flywheelRunning = true;
    const view = renderNav();
    expect(screen.getByTestId('sidebar-flywheel-live')).toHaveTextContent('running');
    view.unmount();

    flywheelRunning = false;
    renderNav();
    expect(screen.getByTestId('sidebar-flywheel')).not.toHaveTextContent('running');
    expect(screen.queryByTestId('sidebar-flywheel-live')).not.toBeInTheDocument();
  });

  it('Flywheel and Order books change tab', () => {
    renderNav();
    fireEvent.click(screen.getByTestId('sidebar-flywheel'));
    fireEvent.click(screen.getByTestId('sidebar-orders'));
    expect(onTabChange.mock.calls).toEqual([['flywheel'], ['orders']]);
  });

  it('Usage follows Order books and is the current page on the usage tab (PAN-6056)', () => {
    renderNav({ activeTab: 'usage' });
    const orders = screen.getByTestId('sidebar-orders');
    const usage = screen.getByTestId('sidebar-usage');
    expect(orders.compareDocumentPosition(usage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(usage).toHaveAttribute('aria-current', 'page');
    expect(orders).not.toHaveAttribute('aria-current');
    fireEvent.click(usage);
    expect(onTabChange).toHaveBeenCalledWith('usage');
  });

  it('More lists every group with its items; Context and Skills sit under System; Agents changes tab', () => {
    renderNav({ experimental: true });
    fireEvent.click(screen.getByTestId('left-nav-more'));
    for (const group of MORE_GROUPS) {
      const section = screen.getByTestId(`left-nav-group-${group.label}`);
      expect(within(section).getByText(group.label)).toBeInTheDocument();
      for (const item of group.items) {
        expect(within(section).getByTestId(`sidebar-${item.id}`)).toHaveTextContent(item.label);
      }
    }
    const system = screen.getByTestId('left-nav-group-System');
    expect(within(system).getByTestId('sidebar-context')).toBeInTheDocument();
    expect(within(system).getByTestId('sidebar-skills')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('sidebar-agents'));
    expect(onTabChange).toHaveBeenCalledWith('agents');
    expect(screen.queryByTestId('left-nav-more-menu')).not.toBeInTheDocument();
  });

  it('hides experimental views unless the setting is on', () => {
    const experimentalIds = MORE_GROUPS.flatMap((g) => g.items).map((i) => i.id).filter(isExperimentalTab);
    expect(experimentalIds.length).toBeGreaterThan(0);

    const view = renderNav({ experimental: false });
    fireEvent.click(screen.getByTestId('left-nav-more'));
    for (const id of experimentalIds) expect(screen.queryByTestId(`sidebar-${id}`)).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar-backlog')).toBeInTheDocument();
    view.unmount();

    renderNav({ experimental: true });
    fireEvent.click(screen.getByTestId('left-nav-more'));
    for (const id of experimentalIds) expect(screen.getByTestId(`sidebar-${id}`)).toBeInTheDocument();
  });
});

describe('LeftNav current-state (PAN-5335 WI-4)', () => {
  const home = { paneId: 'home-1', paneType: 'home' as const, label: 'Home', createdAt: 0, isPermanent: true };
  const agent = { paneId: 'agent-1', paneType: 'agent' as const, label: 'Agent', createdAt: 1 };

  it('neither Project home nor More is current when the active pane is an agent pane', () => {
    usePanesStore.setState({
      panesByWorkspace: { overdeck: [home, agent] },
      activePaneByWorkspace: { overdeck: agent.paneId },
    });
    renderNav({ activeTab: 'command-deck' });
    expect(screen.getByTestId('left-nav-project-home')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('left-nav-more')).not.toHaveAttribute('aria-current');
  });

  it('only Project home is current when the Home pane is active', () => {
    usePanesStore.setState({
      panesByWorkspace: { overdeck: [home, agent] },
      activePaneByWorkspace: { overdeck: home.paneId },
    });
    renderNav({ activeTab: 'command-deck' });
    expect(screen.getByTestId('left-nav-project-home')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('left-nav-more')).not.toHaveAttribute('aria-current');
  });

  it('only Project home is current when no pane is recorded', () => {
    renderNav({ activeTab: 'command-deck' });
    expect(screen.getByTestId('left-nav-project-home')).toHaveAttribute('aria-current', 'page');
  });

  it('only More is current on a plain More tab, and More is not current on settings', () => {
    const view = renderNav({ activeTab: 'health', experimental: true });
    expect(screen.getByTestId('left-nav-project-home')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('left-nav-more')).toHaveAttribute('aria-current', 'page');
    view.unmount();

    renderNav({ activeTab: 'settings' });
    expect(screen.getByTestId('left-nav-more')).not.toHaveAttribute('aria-current');
  });

  it('the More menu has no Command Deck item', () => {
    renderNav({ experimental: true });
    fireEvent.click(screen.getByTestId('left-nav-more'));
    expect(screen.queryByTestId('sidebar-command-deck')).not.toBeInTheDocument();
    expect(MORE_GROUPS.flatMap((g) => g.items).some((item) => item.id === 'command-deck')).toBe(false);
  });
});

describe('LeftNav Files item (PAN-5448)', () => {
  it('renders Files right after Project home with its keycap', () => {
    renderNav();
    const projectHome = screen.getByTestId('left-nav-project-home');
    const files = screen.getByTestId('left-nav-files');
    expect(projectHome.nextElementSibling).toBe(files);
    expect(files).toHaveTextContent('Files');
    expect(files).toHaveTextContent('Ctrl Shift E');
  });

  it('collapsed shows the icon only, with Files as its tooltip', () => {
    renderNav({ collapsed: true });
    const files = screen.getByTestId('left-nav-files');
    expect(files).toHaveAttribute('title', 'Files');
    expect(files).not.toHaveTextContent('Ctrl Shift E');
  });

  it('hides Files for All projects and with no project', () => {
    const view = renderNav({ selectedProject: '__all-projects__' });
    expect(screen.queryByTestId('left-nav-files')).not.toBeInTheDocument();
    view.unmount();

    renderNav({ selectedProject: null as unknown as string });
    expect(screen.queryByTestId('left-nav-files')).not.toBeInTheDocument();
  });

  it('off the deck, a click opens the dock on Files and shows the deck', () => {
    renderNav({ activeTab: 'flywheel' });
    useWorkDockStore.getState().openDock('overdeck', { tab: 'files' });
    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(onOpenProjectDeck).toHaveBeenCalledTimes(1);
    expect(useWorkDockStore.getState().byDeck.overdeck).toMatchObject({ open: true, tab: 'files' });
    expect(onTabChange).not.toHaveBeenCalled();
  });

  it('on the deck, clicks toggle the dock on Files', () => {
    renderNav({ activeTab: 'command-deck' });
    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(useWorkDockStore.getState().byDeck.overdeck).toMatchObject({ open: true, tab: 'files' });
    expect(screen.getByTestId('left-nav-files')).toHaveAttribute('aria-current', 'page');

    fireEvent.click(screen.getByTestId('left-nav-files'));
    expect(useWorkDockStore.getState().byDeck.overdeck.open).toBe(false);
    expect(screen.getByTestId('left-nav-files')).not.toHaveAttribute('aria-current');
    expect(onOpenProjectDeck).not.toHaveBeenCalled();
  });

  it('Files is current only on the deck with the dock on Files', () => {
    useWorkDockStore.getState().openDock('overdeck', { tab: 'files' });
    const view = renderNav({ activeTab: 'flywheel' });
    expect(screen.getByTestId('left-nav-files')).not.toHaveAttribute('aria-current');
    view.unmount();

    useWorkDockStore.getState().openDock('overdeck', { tab: 'changes' });
    renderNav({ activeTab: 'command-deck' });
    expect(screen.getByTestId('left-nav-files')).not.toHaveAttribute('aria-current');
  });
});

describe('LeftNav Work item (PAN-6510 D-8)', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('sits first after the project items, before Flywheel, with the Needs-you count', () => {
    needsYouCount = 2;
    renderNav();
    const ids = Array.from(screen.getByTestId('left-nav').querySelectorAll('[data-testid]'), (el) => el.getAttribute('data-testid'));
    expect(ids.indexOf('sidebar-work')).toBeGreaterThan(ids.indexOf('left-nav-files'));
    expect(ids.indexOf('sidebar-work')).toBeLessThan(ids.indexOf('sidebar-flywheel'));
    expect(screen.getByTestId('sidebar-work')).toHaveTextContent('Work');
    expect(screen.getByTestId('sidebar-work-count')).toHaveTextContent('2');
  });

  it('marks the count while a project is missing (PAN-7255)', () => {
    needsYouCount = 2;
    useNeedsYouPush.setState({ gaps: { waiting: [], failed: [{ key: 'a', name: 'Alpha' }] } });
    renderNav();
    expect(screen.getByText('2+')).toBeInTheDocument();
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS });
  });

  it('shows no count when nothing needs you', () => {
    renderNav();
    expect(screen.getByTestId('sidebar-work')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-work-count')).not.toBeInTheDocument();
  });

  it.each(['kanban', 'pipeline', 'loop', 'metrics'] as Tab[])('is active on the %s work tab', (activeTab) => {
    renderNav({ activeTab, experimental: true });
    expect(screen.getByTestId('sidebar-work').className).toContain('selected-row');
  });

  it('is not active outside Work', () => {
    renderNav({ activeTab: 'flywheel' });
    expect(screen.getByTestId('sidebar-work').className).not.toContain('selected-row');
  });

  it('opens Board when no Work URL is remembered, else the last Work view', () => {
    const view = renderNav();
    fireEvent.click(screen.getByTestId('sidebar-work'));
    expect(onTabChange).toHaveBeenLastCalledWith('kanban');
    view.unmount();

    rememberWorkUrl('/work/loop?q=x');
    renderNav();
    fireEvent.click(screen.getByTestId('sidebar-work'));
    expect(onTabChange).toHaveBeenLastCalledWith('loop');
  });

  it('no duplicate top-level work entries', () => {
    renderNav({ experimental: true });
    fireEvent.click(screen.getByTestId('left-nav-more'));
    for (const id of ['sidebar-kanban', 'sidebar-pipeline', 'sidebar-loop', 'sidebar-metrics']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    expect(screen.getAllByTestId('sidebar-work')).toHaveLength(1);
  });
});
