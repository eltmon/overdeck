/**
 * Health and status leaves of the desktop shell (PAN-6445).
 *
 * Each poll lives in its own component, so a poll result re-renders only that
 * leaf and never `DesktopApp`, `AppChrome` or the routed page beneath them.
 */
import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { ConnectionNotice, NOTICE_BUTTON, useConnectionStatus, useShownConnection } from '../components/ConnectionStatus';
import { useNewBuild } from '../components/NewBuildBanner';
import { useIsShutDown } from '../components/ShutdownBanner';
import { SystemHealthPill, type TopBarSignal } from '../components/SystemHealthPill';
import { useConnectionState } from '../lib/connectionState';
import { usePageStatusPolling } from '../lib/pageStatusPush';
import { requestSettingsSection } from '../lib/settingsSection';
import { selectDashboardLifecycle, useDashboardStore } from '../lib/store';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';
import { type CliproxyStatus, fetchBackendHealth, fetchCliproxyStatus, fetchTrackerStatus, getCachedSupervisorUrl, type JiraSiteStatus, restartCliproxy } from './api';
import { countRunningAgents } from './AppLiveStoreHost';
import { NETWORK_SIGN_ID, NetworkSign } from '../components/NetworkStatusChip';
import { UpdateDialog } from './LazyHosts';

/** The version poll while the event stream is down, or while the server does not answer. */
export const BACKEND_HEALTH_DOWN_POLL_MS = 5_000;
/** PAN-7177: a live event stream already proves that the server answers (it closes, or goes silent for 35 s, when it does not). */
export const BACKEND_HEALTH_LIVE_POLL_MS = 60_000;

/** Polls backend health and feeds the connection store. Renders nothing. */
export function BackendHealthPoller() {
  // Dashboard lifecycle state from event store (restart events)
  const dashboardLifecycle = useDashboardStore(selectDashboardLifecycle);

  const streamVouches = useConnectionState((s) => s.streamLive && s.serverReachable);

  // Backend health check — every 5s while the stream cannot vouch for the
  // server or a probe called it unreachable: only an answer here clears that
  const { isError: backendDown, failureCount: backendFailureCount, dataUpdatedAt, errorUpdatedAt } = useQuery({
    queryKey: ['backend-health'],
    queryFn: fetchBackendHealth,
    refetchInterval: (query) => (streamVouches && query.state.status !== 'error' ? BACKEND_HEALTH_LIVE_POLL_MS : BACKEND_HEALTH_DOWN_POLL_MS),
    refetchIntervalInBackground: true,
    retry: 1, // one retry before marking as error
    retryDelay: 1000,
    staleTime: 0,
  });
  // Feed the connection store (PAN-4279) on every poll: 2 failed polls ⇒
  // unreachable, one success ⇒ reachable, so a single hiccup never latches it.
  const backendUnreachable = backendDown && backendFailureCount >= 2;
  useEffect(() => {
    useConnectionState.getState().setServerReachable(!backendUnreachable);
  }, [backendUnreachable, dataUpdatedAt, errorUpdatedAt]);
  useEffect(() => {
    useConnectionState.getState().setRestarting(dashboardLifecycle.active);
  }, [dashboardLifecycle.active]);
  return null;
}

/**
 * The health dot with the two notices that come and go by themselves (PAN-7212):
 * the connection (PAN-4279: restarting, unreachable, delayed live updates, then a
 * brief "Reconnected") and a newer build (PAN-5236). They live in the bar, where
 * the room is always there, so they never move the page. The connection is no
 * news once a safe shutdown completes (PAN-5342 D-12). `notice` follows them in the menu.
 */
export function TopBarHealth({ notice, children }: { notice?: ReactNode; children?: ReactNode }) {
  const dashboardLifecycle = useDashboardStore(selectDashboardLifecycle);

  // Force Restart for the dashboard backend. Three-layer fallback chain:
  // 1. Electron bridge — most direct, available only in desktop app
  // 2. Dashboard's own endpoint — works when dashboard is wedged but responding
  // 3. Supervisor sidecar — works even when dashboard is fully dead; URL was
  //    cached from the last healthy /api/version poll.
  const restartBackendMutation = useMutation({
    mutationFn: async () => {
      const bridge = window.overdeckBridge;
      if (bridge?.restartDashboard) {
        await bridge.restartDashboard();
        return;
      }

      // Layer 2 — try dashboard endpoint (short timeout since it may hang if wedged)
      try {
        const res = await fetch('/api/system/restart-dashboard', {
          method: 'POST',
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) return;
      } catch {
        // Fall through to supervisor
      }

      // Layer 3 — supervisor sidecar, independent of dashboard process
      const supervisorUrl = getCachedSupervisorUrl();
      if (!supervisorUrl) {
        throw new Error('Dashboard is unreachable and supervisor URL is unknown — try restarting from the CLI.');
      }
      // PAN-5714: the supervisor restarts only for the internal token or this tab's CSRF token.
      // The session mint behind the headers may hang on a wedged dashboard, so it gets 2 s.
      let headerTimer: ReturnType<typeof setTimeout> | undefined;
      const headers = await Promise.race([
        dashboardMutationJsonHeaders(),
        new Promise<never>((_, reject) => { headerTimer = setTimeout(() => reject(new Error('CSRF headers timed out')), 2000); }),
      ]).catch(() => ({})).finally(() => clearTimeout(headerTimer));
      const res = await fetch(`${supervisorUrl}/restart-dashboard`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`Supervisor returned ${res.status}`);
    },
    onSuccess: () => {
      toast.success('Restart requested — reconnecting…');
    },
    onError: (err: Error) => {
      toast.error('Restart failed: ' + err.message);
    },
  });

  const shutDown = useIsShutDown();
  const status = useConnectionStatus(dashboardLifecycle);
  const connection = shutDown ? null : status;
  const shownPhase = connection?.phase ?? null;
  useEffect(() => {
    useShownConnection.setState({ phase: shownPhase });
    return () => useShownConnection.setState({ phase: null });
  }, [shownPhase]);
  const build = useNewBuild();
  const signal: TopBarSignal | null = connection
    ?? (build && { phase: 'new-build', words: 'New version', sentence: build.sentence });

  return (
    <SystemHealthPill
      signal={signal}
      sign={{ node: <NetworkSign />, textId: NETWORK_SIGN_ID }}
      notices={(
        <>
          {connection && (
            <ConnectionNotice
              status={connection}
              onRestartBackend={() => restartBackendMutation.mutate()}
              isRestartBackendPending={restartBackendMutation.isPending}
            />
          )}
          {build && (
            <div data-testid="new-build-notice" title={build.title} className="mb-3 rounded-md border badge-bg-warning badge-border-warning p-2 text-xs text-warning-foreground">
              <p>{build.sentence}</p>
              <button type="button" onClick={build.onReload} className={`mt-2 ${NOTICE_BUTTON}`}>Reload</button>
            </div>
          )}
          {notice}
        </>
      )}
    >
      {children}
    </SystemHealthPill>
  );
}

/** What a Jira site that does not work needs, and the label of its button when Settings can fix it. */
const JIRA_PROBLEMS: Partial<Record<JiraSiteStatus['state'], { text: (row: JiraSiteStatus) => string; action?: string }>> = {
  needs_reconnect: { text: () => 'Jira no longer accepts this sign-in.', action: 'Reconnect Jira' },
  disconnected: { text: () => 'This site is disconnected from Jira.', action: 'Reconnect Jira' },
  signed_out: { text: () => 'This machine is signed out of overdeck.ai, which keeps the Jira sign-in.', action: 'Sign in' },
  missing: { text: () => 'This site has no Jira sign-in or API token.', action: 'Connect Jira' },
  no_permission: { text: () => 'Your Jira account has no permission here. Ask a Jira administrator for access.' },
  unavailable: { text: (row) => `${row.message}.` },
};

function JiraSiteProblem({ row, onOpenSettings }: { row: JiraSiteStatus; onOpenSettings: () => void }) {
  const problem = JIRA_PROBLEMS[row.state];
  if (!problem) return null;
  return (
    <p data-jira-site={row.site} className="text-warning-foreground text-sm">
      <span className="font-semibold">{row.site.replace(/^https?:\/\//, '')}:</span> {problem.text(row)}{' '}
      {problem.action && (
        <button
          onClick={() => {
            requestSettingsSection('tracker-keys');
            onOpenSettings();
          }}
          className="underline hover:opacity-80 font-semibold"
        >
          {problem.action}
        </button>
      )}
    </p>
  );
}

/** Missing tracker API keys and Jira sites that do not work (PAN-6924); the server pushes changes. */
export function MissingTrackerKeysBanner({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [trackerBannerDismissed, setTrackerBannerDismissed] = useState(false);
  // Check tracker status for missing API keys
  const { data: trackerStatus } = useQuery({
    queryKey: ['tracker-status'],
    queryFn: fetchTrackerStatus,
    ...usePageStatusPolling('trackerStatus', 60_000),
    retry: false,
  });
  const configured = trackerStatus?.configured ?? [];
  // A Jira site says itself what it needs, so it is not also listed as a missing JIRA_API_TOKEN.
  const missingKeyTrackers = configured.filter(t => !t.hasKey && !t.jiraSites?.length);
  const jiraProblems = configured.flatMap(t => t.jiraSites ?? []).filter(row => JIRA_PROBLEMS[row.state] !== undefined);
  if ((missingKeyTrackers.length === 0 && jiraProblems.length === 0) || trackerBannerDismissed) return null;
  return (
    <div className="bg-warning/10 border-b border-warning/30 px-4 py-2 flex items-center gap-3 shrink-0">
      <AlertTriangle className="w-4 h-4 text-warning-foreground shrink-0" />
      <div className="min-w-0 flex-1">
        {jiraProblems.map(row => <JiraSiteProblem key={row.site} row={row} onOpenSettings={onOpenSettings} />)}
        {missingKeyTrackers.length > 0 && (
          <p className="text-warning-foreground text-sm">
            <span className="font-semibold">Missing API key{missingKeyTrackers.length > 1 ? 's' : ''}:</span>{' '}
            {missingKeyTrackers.map(t => (
              <span key={t.type}>
                {t.name} (<code className="font-mono text-xs bg-warning/20 px-1 rounded">{t.envVar}</code>)
              </span>
            )).reduce((prev, curr, i) => i === 0 ? [curr] : [...prev, ', ', curr], [] as React.ReactNode[])}.{' '}
            <button
              onClick={onOpenSettings}
              className="underline hover:opacity-80 font-semibold"
            >
              Configure in Settings
            </button>
          </p>
        )}
      </div>
      <button
        onClick={() => setTrackerBannerDismissed(true)}
        className="text-warning-foreground/60 hover:text-warning-foreground shrink-0"
        title="Dismiss"
      >
        ✕
      </button>
    </div>
  );
}

const isCliproxyDown = (status: CliproxyStatus | undefined): boolean => status?.running === false && status.needed !== false;

/** CLIProxy down banner — shown when the GPT subscription sidecar is not running and a model needs it; the server pushes the change, or it polls every 60 s; every 10 s while the sidecar is down. */
export function CliproxyDownBanner() {
  const queryClient = useQueryClient();
  const polling = usePageStatusPolling('cliproxy', 60_000);
  const { data: cliproxyStatus } = useQuery({
    queryKey: ['cliproxy-status'],
    queryFn: fetchCliproxyStatus,
    ...polling,
    refetchInterval: (query) => (isCliproxyDown(query.state.data) ? 10_000 : polling.refetchInterval),
    retry: 1,
    retryDelay: 1000,
    staleTime: 5_000, // PAN-7440: the first answers of the page may already have brought it
  });
  const restartCliproxyMutation = useMutation({
    mutationFn: restartCliproxy,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['cliproxy-status'] });
      toast.success('CLIProxy restarted successfully');
    },
    onError: (err: Error) => {
      toast.error('Failed to restart CLIProxy: ' + err.message);
    },
  });
  if (!isCliproxyDown(cliproxyStatus)) return null;
  return (
    <div className="bg-warning/10 border-b-2 border-warning/40 px-4 py-3 flex items-center gap-3 shrink-0">
      <AlertTriangle className="w-5 h-5 text-warning-foreground shrink-0" />
      <p className="text-warning-foreground text-sm font-semibold flex-1">
        CLIProxy is down — GPT subscription agents will fail.
      </p>
      <button
        onClick={() => restartCliproxyMutation.mutate()}
        disabled={restartCliproxyMutation.isPending}
        className="px-3 py-1.5 bg-warning/20 hover:bg-warning/30 text-warning-foreground text-sm font-semibold rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
      >
        {restartCliproxyMutation.isPending ? 'Restarting…' : 'Restart CLIProxy'}
      </button>
    </div>
  );
}

/**
 * The update dialog. It reads the running-agent count only while open, so the
 * desktop shell never subscribes to `agentsById` (PAN-5292 E-D2).
 */
export function UpdateDialogHost({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  if (!isOpen) return null;
  return <OpenUpdateDialog onClose={onClose} />;
}

function OpenUpdateDialog({ onClose }: { onClose: () => void }) {
  const runningAgentCount = useDashboardStore((s) => countRunningAgents(s.agentsById));
  const queryClient = useQueryClient();
  // PAN-7787: the bar says at once what the updater found, not at the next health poll.
  const close = () => {
    void queryClient.invalidateQueries({ queryKey: ['backend-health'] });
    onClose();
  };
  return (
    <Suspense fallback={null}>
      <UpdateDialog
        isOpen
        runningAgentCount={runningAgentCount}
        onClose={close}
      />
    </Suspense>
  );
}
