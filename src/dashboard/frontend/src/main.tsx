import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { initTelemetry } from './lib/telemetry';
import { installPollPause } from './lib/pollPause';
import { installRequestFailureObserver } from './lib/requestFailures';
import { DialogProvider } from './components/DialogProvider';
import App from './App';
import { installRecovery, RootErrorBoundary } from './recovery';
import { installAnnouncer } from './lib/announcer';
import { useDesignLanguage } from './hooks/useDesignLanguage';
import { useColorTheme } from './hooks/useColorTheme';
import { installQueryRecovery } from './lib/queryRecovery';
import { installModelCatalogRefresh } from './lib/modelCatalogRead';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from './lib/queryClientOptions';
import { LinkPullRequestDialogHost } from './components/chat/LinkPullRequestDialog';
import { AskBotDialogHost } from './components/bots/chats-ask';
import { LinkIssueDialogHost } from './components/chat/LinkIssueDialog';
import { ShowFilesDialogHost } from './components/chat/ShowFilesDialog';
import { ChatTieDialogHost } from './components/chat/chatTies/ChatTieDialog';
import { NeedsYouSync } from './components/NeedsYouSync';
import { PageStatusSync } from './components/PageStatusSync';
import { ProjectOpenSync } from './components/ProjectOpenSync';
import { SkillsPanelHost } from './components/skills/SkillsPanel';
import { ConversationScheduleDialogHost } from './components/chat/ConversationScheduleDialog';
import { PullHereDialogHost } from './components/chat/PullHereDialog';
import { ContinueOnDeviceDialogHost } from './components/chat/continueOnDevice/ContinueOnDeviceDialog';
import { NewConversationDialogHost } from './components/newConversation/NewConversationDialog';
import { StartIssueDialogHost } from './components/Stage/HomePane/StartIssueDialog';
import { PlanDialogHost } from './components/PlanDialogHost';
import { StartWaitDialogHost } from './components/StartWaitDialogHost';
import { ShareDialogHost } from './components/chat/sharing/ShareDialog';
import { ProjectTeamDialogHost } from './components/project/team/projectTeamDialog';
import { AnywhereDialogHost } from './components/Settings/anywhere/AnywhereDialogHost';
import { AgentRequestDialogHost } from './components/AgentRequestDialogHost';
import { AgentQuestionDialogHost } from './components/needsYou/AgentQuestionDialogHost';
import { NeedsYouDialogHost } from './components/needsYou/NeedsYouDialogHost';
import { RestartRecoveryDialogHost } from './components/RestartRecoveryDialog';
import { ExtensionDialogHost } from './components/Stage/panes/browser/extensions/ExtensionDialogHost';
import { ImageLightboxHost } from './components/chat/ImageLightbox';
import { XBriefFileHost } from './components/xbrief/XBriefFileHost';
import { FileOverlayHost } from './components/open/FileOverlayHost';
import { OutsideFileHost } from './components/explorer/outside/OutsideFileHost';
import { DisplayCurrencyBootstrap } from './components/DisplayCurrencyBootstrap';
import { startBootRequests } from './lib/bootRequests';
import { beginFirstAnswers } from './lib/needsYouPush';
import { isPhonePage } from './lib/phonePage';
import { normalizeCurrentRoute, phoneIssueAddress } from './App/routes';
import { installSettingsPathToasts } from './components/settings-path/settingsPathToasts';
import { discardUnclaimedEarlySearch } from './lib/earlySearch';
import { isMemberPage, MemberApp } from './components/team-member/MemberApp';
import './index.css';
import './themes/blueprint.css';
import './themes/studio.css';

// PAN-8027: a link to an issue opens the phone screen on a phone. It loads the page again and nothing starts here:
// the script in index.html chose the theme from this path, and the phone pages have another one.
const phoneAddress = phoneIssueAddress(window.location, {
  coarsePointer: window.matchMedia('(pointer: coarse)').matches,
  screenWidth: window.screen.width,
  screenHeight: window.screen.height,
});
if (phoneAddress) window.location.replace(phoneAddress);

// PAN-630 D-11: /team is a teammate's page (the shared queue, PAN-6520). It renders MemberApp, and none
// of the operator boot work below runs there: a member credential reaches only the
// member routes, so the operator's requests (telemetry reads /api/settings) would all
// be refused, and each refusal writes a line to the host's team access log.
const memberPage = isMemberPage(window.location.pathname);

if (!memberPage && !phoneAddress) {
  installPollPause(); // inside the observer, so a poll that steps aside is not a failure
  installRequestFailureObserver({ client: 'desktop' });
  void initTelemetry();

  // Reconcile the locally-mirrored Overdeck Theme (Ledger/Broadsheet) against
  // config.yaml's resolved ui.theme once at boot — the mirror can be stale
  // relative to a change made on another device or directly in config.yaml.
  void useDesignLanguage.getState().reconcileFromServer();

  // Reconcile the locally-mirrored color theme selection against config.yaml
  // (PAN-4644) once at boot, for the same reason as the design-language
  // reconcile above.
  void useColorTheme.getState().reconcileFromServer();
}

// PAN-7374: the member page does not render App and has no palette.
if (memberPage) discardUnclaimedEarlySearch();

// Recover from asset/module load failures during a server restart (the blank
// page + 404 symptom). Install before render so a failure mid-boot is caught.
installRecovery();

// PAN-8432: before the first render, because a screen reader must know the live region before its text comes.
installAnnouncer();

installSettingsPathToasts();

const queryClient = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
installModelCatalogRefresh(queryClient);

// PAN-4560: the render profiler applies synthetic stream deltas through the
// query cache. Vite replaces MODE at build time, so normal builds drop this.
if (import.meta.env.MODE === 'profile') {
  (window as unknown as { __overdeckQueryClient?: QueryClient }).__overdeckQueryClient = queryClient;
}

if (!memberPage && !phoneAddress) {
  // PAN-3527: the deck's project and conversation lists retry with backoff and
  // refetch when the RPC websocket reconnects, instead of latching empty.
  installQueryRecovery(queryClient);

  // PAN-5178: the session mint (and a deep-linked issue read) go out before any
  // component's request, so they never wait behind the tab-open burst.
  startBootRequests(queryClient);

  // PAN-6056: rewrite a retired path (/costs) before App computes its first tab.
  normalizeCurrentRoute();

  // PAN-7795: before the first paint, which would else show a half-read number.
  beginFirstAnswers();
}

// On the phone, toasts stand at the top, below the notch, so they do not cover the composer (PAN-7869).
const PHONE_TOAST_OFFSET = isPhonePage() ? { top: 'calc(env(safe-area-inset-top) + 16px)' } : undefined;

if (!phoneAddress) ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        {memberPage ? <MemberApp /> : (
        <DialogProvider>
          <App />
          <NeedsYouSync />
          <PageStatusSync />
          <ProjectOpenSync />
          <DisplayCurrencyBootstrap />
          <LinkPullRequestDialogHost />
          <LinkIssueDialogHost />
          <ShowFilesDialogHost />
          <AskBotDialogHost />
          <ChatTieDialogHost />
          <SkillsPanelHost />
          <ConversationScheduleDialogHost />
          <PullHereDialogHost />
          <ContinueOnDeviceDialogHost />
          <NewConversationDialogHost />
          <StartIssueDialogHost />
          <PlanDialogHost />
          <StartWaitDialogHost />
          <ShareDialogHost />
          <ProjectTeamDialogHost />
          <AnywhereDialogHost />
          <AgentRequestDialogHost />
          <AgentQuestionDialogHost />
          <NeedsYouDialogHost />
          <RestartRecoveryDialogHost />
          <ExtensionDialogHost />
          <ImageLightboxHost />
          <XBriefFileHost />
          <OutsideFileHost />
          <FileOverlayHost />
          {/* The only one: App renders the popout windows, the phone page and the dashboard. */}
          <Toaster position={isPhonePage() ? 'top-center' : undefined} mobileOffset={PHONE_TOAST_OFFSET} />
        </DialogProvider>
        )}
      </QueryClientProvider>
    </RootErrorBoundary>
  </React.StrictMode>
);

// Signal the index.html boot watchdog that the bundle loaded and the app
// mounted, so it stands down. If this never runs (entry bundle failed to load
// during a server restart), the watchdog polls the server and reloads once.
(window as Window & { __panMounted?: boolean }).__panMounted = true;
