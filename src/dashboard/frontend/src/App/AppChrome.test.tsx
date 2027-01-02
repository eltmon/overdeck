/**
 * PAN-5292 WI-E10 — the slim top bar. Every leaf is mocked to a marker so the
 * test pins only what AppChrome itself composes: order, removals, the search
 * box and what the health dot hosts.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Tab } from '../components/Header';

const marker = (testId: string) => () => <span data-testid={testId} />;

vi.mock('./topbar/AgentsMenu', () => ({ AgentsMenu: marker('mock-agents-menu') }));
vi.mock('../hooks/useOverdeckBusy', () => ({ useOverdeckBusy: () => false }));
vi.mock('./topbar/Breadcrumb', () => ({ Breadcrumb: marker('mock-crumb') }));
vi.mock('../components/flywheel/NeedsYouIndicator', () => ({ NeedsYouIndicator: marker('mock-needs-you') }));
vi.mock('../components/toApprove/ToApproveIndicator', () => ({ ToApproveIndicator: marker('mock-to-approve') }));
vi.mock('./topbar/ResumeOfferButton', () => ({ ResumeOfferButton: marker('mock-resume-offer') }));
vi.mock('../components/DeaconPauseToggle', () => ({
  DeaconFrozenChip: marker('mock-deacon-chip'),
  DeaconPauseToggle: marker('mock-auto-resume'),
}));
vi.mock('../components/StoppedAgentsBanner', () => ({
  StoppedAgentsBanner: ({ variant }: { variant?: string }) => <span data-testid={`mock-stopped-${variant}`} />,
}));
vi.mock('../components/ClaudeAccountBanner', () => ({
  ClaudeAccountBanner: ({ variant }: { variant: string }) => <span data-testid={`mock-claude-account-${variant}`} />,
}));
vi.mock('../components/LowCostModePill', () => ({ LowCostModePill: marker('mock-low-cost') }));
vi.mock('../components/NetworkStatusChip', () => ({ NetworkStatusChip: marker('mock-network-status'), NetworkMenuNotice: marker('mock-network-section') }));
vi.mock('../components/StaleBuildChip', () => ({ StaleBuildChip: marker('mock-stale-build') }));
vi.mock('../components/conversation-search-indexing/ConversationSearchIndexingIndicator', () => ({ ConversationSearchIndexingIndicator: marker('mock-indexing') }));
vi.mock('../components/GitHubQuotaPill', () => ({ GitHubQuotaSection: marker('mock-quota-section') }));
vi.mock('../components/CloisterStatusBar', () => ({ CloisterStatusBar: marker('mock-cloister') }));
vi.mock('../components/tts/TtsControl', () => ({ TtsControl: marker('mock-tts-control') }));
vi.mock('../components/SystemHealthPill', () => ({
  HealthSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));

vi.mock('../components/project/new/AddProjectDialog', () => ({ AddProjectDialogHost: () => null }));
// PAN-5342: the banner and the System-controls entry are markers.
vi.mock('../components/ShutdownBanner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/ShutdownBanner')>()),
  ShutdownBanner: marker('mock-shutdown-banner'),
}));
vi.mock('../components/ShutdownDialog', () => ({ ShutdownSystemControl: marker('mock-shutdown-control') }));
// PAN-6445: the health/status leaves own their polls; AppHealthHosts.render-count.test.tsx covers them.
vi.mock('./AppHealthHosts', () => ({
  TopBarHealth: ({ notice, children }: { notice?: ReactNode; children?: ReactNode }) => <div data-testid="mock-health-dot">{notice}{children}</div>,
  MissingTrackerKeysBanner: marker('mock-tracker-banner'),
  CliproxyDownBanner: marker('mock-cliproxy-banner'),
}));
// The system-notices row and banners above the bar are unchanged by this child.
for (const [path, name] of [
  ['../components/CodexAuthBanner', 'CodexAuthBanner'],
  ['../components/ConversationSearchBanner', 'ConversationSearchBanner'],
  ['../components/HttpsAddressBanner', 'HttpsAddressBanner'],
  ['../components/InotifyPressureBanner', 'InotifyPressureBanner'],
  ['../components/LinearMcpAuthBanner', 'LinearMcpAuthBanner'],
  ['../components/RestartApprovalBanner', 'RestartApprovalBanner'],
  ['../components/GitHubRateLimitBanner', 'GitHubRateLimitBanner'],
  ['../components/HeldStartBanner', 'HeldStartBanner'],
  ['../components/SetupChecklistBanner', 'SetupChecklistBanner'],
  ['../components/ClaudeCodeUpgradeBanner', 'ClaudeCodeUpgradeBanner'],
  ['../components/SyncRequiredBanner', 'SyncRequiredBanner'],
] as const) {
  vi.doMock(path, () => ({ [name]: () => null }));
}

const { AppChrome } = await import('./AppChrome');
const { useDashboardStore } = await import('../lib/store');
const { PALETTE_SEARCH_PLACEHOLDER, paletteKeycap } = await import('./appChromeLabels');

function renderChrome(overrides: { activeTab?: Tab; onPaletteOpen?: () => void; onGoHome?: () => void; isSessionFeedSidebarOpen?: boolean; onToggleSessionFeedSidebar?: () => void } = {}) {
  // PAN-7787: the version link is real here, and reads the health poll's answer.
  const client = new QueryClient();
  client.setQueryData(['backend-health'], { version: '0.102.0' });
  return render(
    <QueryClientProvider client={client}>
      <AppChrome
        activeTab={overrides.activeTab ?? 'home'}
        selectedProjectKey="overdeck"
        isSessionFeedSidebarOpen={overrides.isSessionFeedSidebarOpen ?? true}
        onToggleSessionFeedSidebar={overrides.onToggleSessionFeedSidebar ?? vi.fn()}
        onPaletteOpen={overrides.onPaletteOpen ?? vi.fn()}
        onOpenSettings={vi.fn()}
        onProjectCreated={vi.fn()}
        onGoHome={overrides.onGoHome ?? vi.fn()}
        onOpenUpdater={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

function domOrder(...testIds: string[]): number[] {
  const all = Array.from(document.body.querySelectorAll('[data-testid]')).map((el) => el.getAttribute('data-testid'));
  return testIds.map((id) => all.indexOf(id));
}

describe('AppChrome top bar (PAN-5292)', () => {
  afterEach(() => {
    useDashboardStore.setState({ shutdown: null } as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('stands in one banner with the notices (PAN-8432)', () => {
    renderChrome();
    const banner = screen.getByRole('banner');
    expect(banner).toContainElement(screen.getByTestId('mock-tracker-banner'));
    for (const id of ['mock-crumb', 'mock-tts-control']) expect(banner).toContainElement(screen.getByTestId(id));
    expect(within(banner).getByRole('link', { name: 'Version v0.102.0, open the changelog' })).toBeInTheDocument();
  });

  it('leads with the Overdeck brand, which opens Home (PAN-5293 F-D14)', () => {
    const onGoHome = vi.fn();
    renderChrome({ onGoHome });
    const brand = screen.getByTestId('topbar-brand');
    expect(brand).toHaveTextContent('Overdeck');
    expect(domOrder('topbar-brand', 'mock-crumb', 'topbar-search').every((v, i, a) => i === 0 || v > a[i - 1]!)).toBe(true);
    fireEvent.click(brand);
    expect(onGoHome).toHaveBeenCalledTimes(1);
  });

  it('puts the version link directly after the brand, outside its button (PAN-7787)', () => {
    renderChrome();
    const link = within(screen.getByTestId('topbar')).getByRole('link', { name: 'Version v0.102.0, open the changelog' });
    const brand = screen.getByTestId('topbar-brand');
    expect(brand.nextElementSibling).toBe(link);
    expect(brand).not.toContainElement(link);
  });

  it('opens the left-column drawer from the app bar (PAN-5293 F-D18)', () => {
    const opened = vi.fn();
    window.addEventListener('overdeck:open-left-column', opened);
    renderChrome();
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener('overdeck:open-left-column', opened);
  });

  it('places the agents menu, Needs you, Resume, the health dot and the theme toggle in that order', () => {
    renderChrome();
    const order = domOrder('mock-agents-menu', 'mock-needs-you', 'mock-to-approve', 'mock-resume-offer', 'mock-health-dot', 'topbar-theme');
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('renders the TTS control in the top bar between the health dot and the theme toggle, outside the exception chips (PAN-6650)', () => {
    renderChrome();
    const topbar = screen.getByTestId('topbar');
    expect(within(topbar).getByTestId('mock-tts-control')).toBeInTheDocument();
    expect(within(screen.getByTestId('topbar-exception-chips')).queryByTestId('mock-tts-control')).toBeNull();
    const order = domOrder('mock-health-dot', 'mock-tts-control', 'topbar-theme');
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('says the network state in the health menu too, where a phone finds it (PAN-7408)', () => {
    renderChrome();
    expect(within(screen.getByTestId('mock-health-dot')).getByTestId('mock-network-section')).toBeInTheDocument();
  });

  it('renders the six exception chips between Needs you and the health dot', () => {
    renderChrome();
    const [needsYou, deacon, stopped, claudeAccount, lowCost, stale, indexing, dot] = domOrder(
      'mock-needs-you', 'mock-deacon-chip', 'mock-stopped-pill', 'mock-claude-account-pill', 'mock-low-cost', 'mock-stale-build', 'mock-indexing', 'mock-health-dot',
    );
    expect([needsYou, deacon, stopped, claudeAccount, lowCost, stale, indexing, dot]).toEqual(
      [needsYou, deacon, stopped, claudeAccount, lowCost, stale, indexing, dot].slice().sort((a, b) => a! - b!),
    );
    expect(deacon).toBeGreaterThan(needsYou!);
  });

  it('puts the old-account chip inside the exception chips, not in the system-notices row', () => {
    renderChrome();
    expect(within(screen.getByTestId('topbar-exception-chips')).getByTestId('mock-claude-account-pill')).toBeInTheDocument();
    expect(document.querySelector('[data-component="system-notices-row"]')!.querySelector('[data-testid^="mock-claude-account"]')).toBeNull();
  });

  it('shows none of the retired bar items', () => {
    renderChrome();
    expect(screen.queryByRole('button', { name: /Stop all/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Emergency stop/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'System controls' })).toBeNull();
    for (const testId of ['decisions-indicator', 'github-quota-pill', 'running-agents-pill']) {
      expect(document.querySelector(`[data-testid="${testId}"]`)).toBeNull();
    }
  });

  it('shows the Activity feed toggle on every page with pressed state and ] tooltip', () => {
    const onToggleSessionFeedSidebar = vi.fn();
    const { unmount } = renderChrome({ activeTab: 'flywheel', onToggleSessionFeedSidebar });
    const toggle = screen.getByRole('button', { name: 'Toggle activity feed' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(toggle).toHaveAttribute('title', 'Activity Feed (])');
    fireEvent.click(toggle);
    expect(onToggleSessionFeedSidebar).toHaveBeenCalledOnce();
    unmount();

    renderChrome({ activeTab: 'command-deck', isSessionFeedSidebarOpen: false });
    expect(screen.getByRole('button', { name: 'Toggle activity feed' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('opens the palette from the search box, which names what it searches and shows the palette keycap', () => {
    const onPaletteOpen = vi.fn();
    renderChrome({ onPaletteOpen });
    const search = screen.getByTestId('topbar-search');
    expect(search).toHaveTextContent(PALETTE_SEARCH_PLACEHOLDER);
    expect(within(search).getByText(paletteKeycap())).toBeInTheDocument();
    fireEvent.click(search);
    expect(onPaletteOpen).toHaveBeenCalledTimes(1);
  });

  it('renders the shutdown banner above the system-notices row (PAN-5342)', () => {
    renderChrome();
    const banner = screen.getByTestId('mock-shutdown-banner');
    const row = document.querySelector('[data-component="system-notices-row"]')!;
    expect(banner.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('mounts the tracker and CLIProxy banners above the bar (PAN-6445)', () => {
    renderChrome();
    const order = domOrder('mock-tracker-banner', 'mock-cliproxy-banner', 'topbar');
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('lets the search box give way in one size container with the crumb (PAN-5585, PAN-6977, PAN-8327)', () => {
    renderChrome();
    expect(screen.getByTestId('topbar')).toBeInTheDocument();
    const brand = screen.getByTestId('topbar-brand');
    // PAN-8332: and in a full bar at any width, from the first step.
    expect(within(brand).getByText('Overdeck')).toHaveClass('max-lg:hidden', 'group-data-[out~=chip-words]/topbar:hidden');
    const search = screen.getByTestId('topbar-search');
    expect(search).toHaveClass('flex-1', 'basis-0', '@container/search', 'min-[900px]:min-w-[42px]');
    expect(within(search).getByText(PALETTE_SEARCH_PLACEHOLDER)).toHaveClass('hidden', 'min-[900px]:@[60px]/search:block');
    expect(within(search).getByText(paletteKeycap())).toHaveClass('hidden', 'min-[900px]:@[170px]/search:block');
    const middle = search.parentElement!;
    expect(middle).toHaveClass('@container/middle', 'min-w-[10px]', 'min-[900px]:min-w-[54px]');
    expect(screen.getByTestId('mock-crumb').parentElement).toBe(middle);
  });

  it('reads the header tokens on the bar and its controls, and never on an element that holds a menu (PAN-7134 D-3)', () => {
    renderChrome();
    const bar = screen.getByTestId('topbar');
    expect(bar).toHaveClass('bg-chrome', 'border-chrome-border');
    for (const testId of ['topbar-open-navigation', 'topbar-brand', 'topbar-search', 'topbar-theme', 'topbar-activity-feed']) {
      expect(screen.getByTestId(testId)).toHaveClass('chrome-control');
    }
    expect(screen.getByTestId('topbar-search')).toHaveClass('bg-chrome-field');
    // Each marker stands for a component that renders its menu beside its trigger, so header
    // colors on anything around it would put white text on a white menu.
    const components = bar.querySelectorAll('[data-testid^="mock-"]');
    expect(components.length).toBeGreaterThan(10);
    for (const component of components) expect(component.closest('.chrome-control'), component.getAttribute('data-testid')!).toBeNull();
  });

  it('hosts the quota, auto-resume, stopped-agents, old-account and system-controls sections in the health dot', () => {
    renderChrome();
    const dot = screen.getByTestId('mock-health-dot');
    expect(within(dot).getByTestId('mock-quota-section')).toBeInTheDocument();
    expect(within(within(dot).getByRole('region', { name: 'Auto-resume' })).getByTestId('mock-auto-resume')).toBeInTheDocument();
    expect(within(dot).getByTestId('mock-stopped-section')).toBeInTheDocument();
    expect(within(dot).getByTestId('mock-claude-account-section')).toBeInTheDocument();
    const controls = within(dot).getByRole('region', { name: 'System controls' });
    expect(within(controls).getByTestId('mock-cloister')).toBeInTheDocument();
    expect(within(controls).getByTestId('mock-shutdown-control')).toBeInTheDocument();
  });
});
