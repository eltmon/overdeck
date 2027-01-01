import { Menu, Search } from 'lucide-react';
import { DeaconFrozenChip, DeaconPauseToggle } from '../components/DeaconPauseToggle';
import { LowCostModePill } from '../components/LowCostModePill';
import { NeedsYouIndicator } from '../components/flywheel/NeedsYouIndicator';
import { ToApproveIndicator } from '../components/toApprove/ToApproveIndicator';
import { CloisterStatusBar } from '../components/CloisterStatusBar';
import { StoppedAgentsBanner } from '../components/StoppedAgentsBanner';
import { CodexAuthBanner } from '../components/CodexAuthBanner';
import { ConversationSearchBanner } from '../components/ConversationSearchBanner';
import { HttpsAddressBanner } from '../components/HttpsAddressBanner';
import { InotifyPressureBanner } from '../components/InotifyPressureBanner';
import { LinearMcpAuthBanner } from '../components/LinearMcpAuthBanner';
import { RestartApprovalBanner } from '../components/RestartApprovalBanner';
import { GitHubRateLimitBanner } from '../components/GitHubRateLimitBanner';
import { GitHubQuotaSection } from '../components/GitHubQuotaPill';
import { SetupChecklistBanner } from '../components/SetupChecklistBanner';
import { ClaudeCodeUpgradeBanner } from '../components/ClaudeCodeUpgradeBanner';
import { ClaudeAccountBanner } from '../components/ClaudeAccountBanner';
import { SyncRequiredBanner } from '../components/SyncRequiredBanner';
import { ShutdownBanner } from '../components/ShutdownBanner';
import { ShutdownSystemControl } from '../components/ShutdownDialog';
import { HealthSection } from '../components/SystemHealthPill';
import { StaleBuildChip } from '../components/StaleBuildChip';
import { NetworkMenuNotice, NetworkStatusChip } from '../components/NetworkStatusChip';
import { HeldStartBanner } from '../components/HeldStartBanner';
import { TtsControl } from '../components/tts/TtsControl';
import { ConversationSearchIndexingIndicator } from '../components/conversation-search-indexing/ConversationSearchIndexingIndicator';
import type { Tab } from '../components/Header';
import { useOverdeckBusy } from '../hooks/useOverdeckBusy';
import { OverdeckMark } from '../components/OverdeckMark';
import { OPEN_LEFT_COLUMN_EVENT } from '../components/frame/LeftColumn';
import { PALETTE_SEARCH_PLACEHOLDER, paletteKeycap } from './appChromeLabels';
import { AgentsMenu } from './topbar/AgentsMenu';
import { VersionLink } from './topbar/VersionLink';
import { ResumeOfferButton } from './topbar/ResumeOfferButton';
import { Breadcrumb } from './topbar/Breadcrumb';
import { ActivityFeedButton, ThemeToggleButton } from './topbar/BarButtons';
import { MovedControls } from './topbar/MovedControls';
import { useBarFit } from './topbar/barFit';
import { AddProjectDialogHost } from '../components/project/new/AddProjectDialog';
import type { CreatedProject } from '../components/project/new/projectCreateTypes';
import { CliproxyDownBanner, MissingTrackerKeysBanner, TopBarHealth } from './AppHealthHosts';

interface AppChromeProps {
  activeTab: Tab;
  selectedProjectKey: string | null;
  /** The epic whose page is on screen (PAN-7139). */
  epicKey?: string | null;
  isSessionFeedSidebarOpen: boolean;
  onToggleSessionFeedSidebar: () => void;
  /** Open the command palette (the top bar's search box, PAN-5292 E-D15). */
  onPaletteOpen: () => void;
  onOpenSettings: () => void;
  /** A project was added through the Add-project modal this chrome hosts. */
  onProjectCreated: (project: CreatedProject) => void;
  /** The brand cell opens Home (PAN-5293 F-D14). */
  onGoHome: () => void;
  /** The newer version beside the brand opens the updater (PAN-7787). */
  onOpenUpdater: () => void;
}

export function AppChrome({
  activeTab,
  selectedProjectKey,
  epicKey,
  isSessionFeedSidebarOpen,
  onToggleSessionFeedSidebar,
  onPaletteOpen,
  onOpenSettings,
  onProjectCreated,
  onGoHome,
  onOpenUpdater,
}: AppChromeProps) {
  const barRef = useBarFit();
  return (
    <header className="shrink-0">
      <AddProjectDialogHost onCreated={onProjectCreated} />
      {/* PAN-5342: the safe-shutdown drain, on every page while it runs. */}
      <ShutdownBanner />
      {/* PAN-2908 C-FRESH: system notices render in ONE slim row instead of
          stacked full-width banners. No notice is wider than the row: a wider one
          widens the page, which then scrolls sideways when a control is brought
          into view (PAN-7487). */}
      <div data-component="system-notices-row" className="flex flex-wrap items-stretch border-b border-border [&>*]:max-w-full">
        {/* A deploy script, `pan reload`, or `pan restart` is blocked waiting
            for the operator to approve a dashboard restart (PAN-3729) */}
        <RestartApprovalBanner />

        {/* A start in low-data mode held agents and stacks (PAN-7396) */}
        <HeldStartBanner />

        {/* GitHub calls are paused after a rate-limit refusal (PAN-4264) */}
        <GitHubRateLimitBanner />

        {/* Setup checklist — shown while a required host tool (tmux, git, node,
            claude) is missing from the server's PATH (PAN-774). Hidden on the
            Home tab, which shows the "Get set up" card instead (PAN-4282). */}
        <SetupChecklistBanner activeTab={activeTab} />

        {/* Claude Code launch binary is older than a configured model's minimum (PAN-4359) */}
        <ClaudeCodeUpgradeBanner />

        {/* Package/context inputs changed since the last pan sync. */}
        <SyncRequiredBanner />

        {/* Codex Auth Banner — shown when Codex OAuth tokens are expired/burned */}
        <CodexAuthBanner />

        {/* Conversation Search Banner — shown when transcript indexing/palette
            search cannot run (no API key, out of credits, quota, network) */}
        <ConversationSearchBanner onOpenSettings={onOpenSettings} />

        {/* inotify file-watcher budget nearly exhausted — new dev servers
            would fail with ENOSPC (PAN-3063) */}
        <InotifyPressureBanner />

        {/* Linear MCP Auth Banner — shown when agents are blocked on Linear OAuth (PAN-2997) */}
        <LinearMcpAuthBanner />

        {/* A plain HTTP page shares six connections between all tabs; offer the HTTPS address (PAN-7164) */}
        <HttpsAddressBanner />
      </div>

      {/* These two live in leaf components (PAN-6445), so their polls re-render
          only themselves. A notice up here moves the whole page, so it is for what
          waits for the operator; what comes and goes by itself (the connection, a
          newer build) is in the health dot's place in the bar (PAN-7212). */}
      <MissingTrackerKeysBanner onOpenSettings={onOpenSettings} />

      <CliproxyDownBanner />

      {/* App bar (PAN-5292) — crumb · search box (opens the palette) · agents
          menu, Needs you, Resume (PAN-6011), exception chips, health dot, theme. AppChrome calls no
          store selector: every count lives in its own leaf component (E-D1),
          including the shutdown banner and the connection status. */}
      <div ref={barRef} data-testid="topbar" className="group/topbar relative flex h-12 shrink-0 items-center gap-2 sm:gap-3 border-b border-chrome-border bg-chrome px-3">
        {/* PAN-5293 F-D18: below 900 px the left column is a drawer opened here. */}
        <button
          type="button"
          aria-label="Open navigation"
          data-testid="topbar-open-navigation"
          onClick={() => window.dispatchEvent(new Event(OPEN_LEFT_COLUMN_EVENT))}
          className="chrome-control rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground min-[900px]:hidden"
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
        </button>
        {/* PAN-7787: the version reads as part of the name, but is no part of the button. */}
        <div className="flex shrink-0 items-center gap-1">
          <BrandHome onGoHome={onGoHome} />
          <VersionLink onOpenUpdater={onOpenUpdater} />
        </div>
        {/* PAN-8327: a size container decides whether the crumb or the search box gives way. It has no
            width of its own, so its minimum widths keep both clear of the signs on the right: the search
            box's icon (42 px) and the gap before it (54 = 42 + 12, 38 = 26 + 12). Below 640 px it is the
            search box's padding and border (10 px), or the agents button covers the icon.
            PAN-8332: a bar that gives way (`data-out`) makes real room: the search box keeps 26 px (from
            900 px 42 px), and from 768 px the crumb keeps 80 px (118 = 26 + 12 + 80, 134 = 42 + 12 + 80). */}
        <div className="@container/middle flex min-w-[10px] flex-1 items-center gap-2 sm:min-w-[26px] sm:gap-3 md:min-w-[38px] min-[900px]:min-w-[54px] group-[[data-out]]/topbar:min-w-[26px] md:group-[[data-out]]/topbar:min-w-[118px] min-[900px]:group-[[data-out]]/topbar:min-w-[134px]">
          <Breadcrumb activeTab={activeTab} selectedProjectKey={selectedProjectKey} epicKey={epicKey} />

          <button
            type="button"
            onClick={onPaletteOpen}
            className="chrome-control bg-chrome-field @container/search mx-auto flex max-w-md flex-1 basis-0 items-center gap-2 rounded-lg border border-border px-3 py-1.5 min-w-0 max-[899px]:px-1 sm:min-w-[26px] min-[900px]:min-w-[42px] text-sm text-muted-foreground transition-colors hover:bg-accent"
            title="Search"
            data-testid="topbar-search"
          >
            <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
            {/* The text and the keycap show when the box itself has room for them. */}
            <span className="hidden truncate min-[900px]:@[60px]/search:block">{PALETTE_SEARCH_PLACEHOLDER}</span>
            <kbd className="ml-auto hidden shrink-0 rounded border border-border px-1.5 text-[11px] min-[900px]:@[170px]/search:block">{paletteKeycap()}</kbd>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 group-data-[out~=padding]/topbar:gap-1">
          <AgentsMenu />
          <NeedsYouIndicator />
          <ToApproveIndicator />
          <ResumeOfferButton />
          {/* Exception chips: each renders only while its condition is true (E-D9). */}
          <div data-testid="topbar-exception-chips" className="flex items-center gap-1.5 max-sm:hidden group-data-[out~=chips]/topbar:hidden">
            <DeaconFrozenChip />
            <StoppedAgentsBanner variant="pill" />
            {/* PAN-6362: sessions blocked on the old Claude account after a /login (PAN-6352). */}
            <ClaudeAccountBanner variant="pill" />
            <LowCostModePill onOpenSettings={onOpenSettings} />
            <NetworkStatusChip onOpenSettings={onOpenSettings} />
            <StaleBuildChip />
            <ConversationSearchIndexingIndicator onOpenSettings={onOpenSettings} />
          </div>
          <TopBarHealth
            notice={(
              <>
                <NetworkMenuNotice onOpenSettings={onOpenSettings} />
                <MovedControls feedOpen={isSessionFeedSidebarOpen} onToggleFeed={onToggleSessionFeedSidebar} onOpenSettings={onOpenSettings} />
              </>
            )}
          >
            <GitHubQuotaSection />
            <HealthSection title="Auto-resume"><DeaconPauseToggle /></HealthSection>
            <StoppedAgentsBanner variant="section" />
            <ClaudeAccountBanner variant="section" />
            <HealthSection title="System controls">
              <CloisterStatusBar onOpenSettings={onOpenSettings} />
              <ShutdownSystemControl />
            </HealthSection>
          </TopBarHealth>
          {/* PAN-6650: TTS mute, volume and settings, in the bar while it has room (PAN-8332). The class
              stands on this wrapper: on a control it would hide the health menu's copy too. */}
          <div data-testid="topbar-quiet-controls" className="flex items-center gap-1.5 group-data-[out~=quiet]/topbar:hidden">
            <TtsControl />
            <ThemeToggleButton />
          </div>
          <ActivityFeedButton open={isSessionFeedSidebarOpen} onToggle={onToggleSessionFeedSidebar} className="group-data-[out~=feed]/topbar:hidden" />
        </div>
      </div>
    </header>
  );
}

/** PAN-5293 F-D14: the brand at the left of the app bar; the mark orbits while Overdeck is busy. */
function BrandHome({ onGoHome }: { onGoHome: () => void }) {
  const busy = useOverdeckBusy();
  return (
    <button
      type="button"
      onClick={onGoHome}
      title="Go to Home"
      data-testid="topbar-brand"
      className="chrome-control flex shrink-0 items-center gap-2 rounded-md px-1 py-1 transition-opacity hover:opacity-80"
    >
      <OverdeckMark className="h-5 w-5 shrink-0 text-primary" orbiting={busy} />
      {/* PAN-8332: only a name, so it is the first to go in a full bar; the mark stays. */}
      <span className="font-display text-base font-semibold text-foreground max-lg:hidden group-data-[out~=chip-words]/topbar:hidden">Overdeck</span>
    </button>
  );
}
