import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { initTelemetry } from './lib/telemetry';
import { installRequestFailureObserver } from './lib/requestFailures';
import { DialogProvider } from './components/DialogProvider';
import App from './App';
import { installRecovery, RootErrorBoundary } from './recovery';
import { useDesignLanguage } from './hooks/useDesignLanguage';
import { useColorTheme } from './hooks/useColorTheme';
import { installQueryRecovery } from './lib/queryRecovery';
import { LinkPullRequestDialogHost } from './components/chat/LinkPullRequestDialog';
import { SkillsPanelHost } from './components/skills/SkillsPanel';
import { ConversationScheduleDialogHost } from './components/chat/ConversationScheduleDialog';
import { PullHereDialogHost } from './components/chat/PullHereDialog';
import { ContinueOnDeviceDialogHost } from './components/chat/continueOnDevice/ContinueOnDeviceDialog';
import { NewConversationDialogHost } from './components/newConversation/NewConversationDialog';
import { ShareDialogHost } from './components/chat/sharing/ShareDialog';
import { AnywhereDialogHost } from './components/Settings/anywhere/AnywhereDialogHost';
import { AgentRequestDialogHost } from './components/AgentRequestDialogHost';
import { RestartRecoveryDialogHost } from './components/RestartRecoveryDialog';
import { ExtensionDialogHost } from './components/Stage/panes/browser/extensions/ExtensionDialogHost';
import { ImageLightboxHost } from './components/chat/ImageLightbox';
import { DisplayCurrencyBootstrap } from './components/DisplayCurrencyBootstrap';
import { startBootRequests } from './lib/bootRequests';
import { normalizeCurrentRoute } from './App/routes';
import './index.css';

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

// Recover from asset/module load failures during a server restart (the blank
// page + 404 symptom). Install before render so a failure mid-boot is caught.
installRecovery();

/**
 * Retry on transient network errors (PAN-207: ERR_NETWORK_CHANGED)
 *
 * Docker network operations during workspace/container creation can
 * briefly disrupt browser TCP connections. Retry automatically.
 */
function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) {
    const msg = error.message.toLowerCase();
    return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('network request failed');
  }
  return false;
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: 60_000,      // 60s fallback poll (WebSocket RPC handles real-time)
      staleTime: 30_000,            // Data considered fresh for 30s
      refetchIntervalInBackground: false, // Don't poll when tab is hidden
      retry: (failureCount, error) => isNetworkError(error) && failureCount < 3,
    },
    mutations: {
      retry: (failureCount, error) => isNetworkError(error) && failureCount < 3,
      retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 8000),
    },
  },
});

// PAN-4560: the render profiler applies synthetic stream deltas through the
// query cache. Vite replaces MODE at build time, so normal builds drop this.
if (import.meta.env.MODE === 'profile') {
  (window as unknown as { __overdeckQueryClient?: QueryClient }).__overdeckQueryClient = queryClient;
}

// PAN-3527: the deck's project and conversation lists retry with backoff and
// refetch when the RPC websocket reconnects, instead of latching empty.
installQueryRecovery(queryClient);

// PAN-5178: the session mint (and a deep-linked issue read) go out before any
// component's request, so they never wait behind the tab-open burst.
startBootRequests(queryClient);

// PAN-6056: rewrite a retired path (/costs) before App computes its first tab.
normalizeCurrentRoute();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <DialogProvider>
          <App />
          <DisplayCurrencyBootstrap />
          <LinkPullRequestDialogHost />
          <SkillsPanelHost />
          <ConversationScheduleDialogHost />
          <PullHereDialogHost />
          <ContinueOnDeviceDialogHost />
          <NewConversationDialogHost />
          <ShareDialogHost />
          <AnywhereDialogHost />
          <AgentRequestDialogHost />
          <RestartRecoveryDialogHost />
          <ExtensionDialogHost />
          <ImageLightboxHost />
        </DialogProvider>
      </QueryClientProvider>
    </RootErrorBoundary>
  </React.StrictMode>
);

// Signal the index.html boot watchdog that the bundle loaded and the app
// mounted, so it stands down. If this never runs (entry bundle failed to load
// during a server restart), the watchdog polls the server and reloads once.
(window as Window & { __panMounted?: boolean }).__panMounted = true;
