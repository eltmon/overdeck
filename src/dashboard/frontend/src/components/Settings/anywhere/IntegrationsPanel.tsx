/**
 * Settings → Anywhere → Integrations (PAN-6528 WI-7a, FR-1, FR-2, FR-6, D-12, D-17).
 *
 * Lists the account's Linear and Slack installs (which machine receives each one's events, its status
 * and its installer), the delegation opt-ins of this machine and the requests the intake recorded instead of
 * running. The first load reads this machine's installs cache; **Refresh** asks overdeck.ai again
 * (`?fresh=1`, D-3), because the Worker does not broadcast allowlist edits. Linear and Slack names are
 * third-party text and render as React text only.
 *
 * WI-7b: **Install Linear**, **Install Slack** (PAN-6603) and **Reconnect** share one pop-up-safe handler (D-11); **Uninstall**
 * asks for an in-app confirmation first (D-13). WI-8: each row carries its allowlist editor, and a Slack row its channel
 * defaults.
 * Starting a Slack install or reconnect also turns on Slack requests on this machine, so the list is
 * read again after it. A row names its provider only when the list has a Slack install (PAN-6603 D-10).
 *
 * A Jira sign-in (PAN-6924) is listed too, but managed under Tracker Keys: disconnecting it must also
 * change which account this machine uses for the site.
 *
 * PAN-7000: the root element carries `data-state` (`loading`, `ready`, `error` or `idle`), and e2e
 * specs wait on it before reading the panel's text.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { formatRelativeTime } from '../../../lib/dashboard-utils';
import { openSettingsSection } from '../../../lib/settingsSection';
import { useConfirm } from '../../DialogProvider';
import { apiError, isOk } from './anywhereApi';
import { IntegrationAllowlist } from './IntegrationAllowlist';
import {
  fetchIntegrations,
  INTEGRATIONS_QUERY_KEY,
  IntegrationsLoadError,
  loadIntegrations,
  PROVIDER_NAMES,
  startInstall,
  uninstallIntegration,
  type IntegrationInstallRow,
  type IntegrationInstallUrlResponse,
  type IntegrationRequestRow,
  type IntegrationsResponse,
} from './integrationsApi';
import { SlackChannelDefaults } from './SlackChannelDefaults';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

const RECENT_REQUESTS_SHOWN = 20;

const buttonClass = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted/40 transition-colors disabled:opacity-50';
const destructiveButtonClass = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50';
const RECONNECT_TITLE = "Reconnecting from this machine moves this installation's events to this machine.";

/** The providers whose app is installed from this panel. */
type AppProvider = 'linear' | 'slack';

const APP_TEXT: Record<AppProvider, { installTitle?: string; reconnectTitle: string; uninstallMessage: string }> = {
  linear: {
    reconnectTitle: RECONNECT_TITLE,
    uninstallMessage:
      'Overdeck revokes its Linear access and deletes this installation, its allowlist and any held events. People can no longer delegate to Overdeck in this workspace.',
  },
  slack: {
    installTitle: 'Also turns on Slack requests on this machine: people on the allowlist can then start agents here.',
    reconnectTitle: `${RECONNECT_TITLE} It also turns on Slack requests on this machine.`,
    uninstallMessage:
      'Overdeck leaves this Slack workspace and deletes this installation, its allowlist and any held events. People can no longer ask Overdeck for work there.',
  },
};

function appOf(install: IntegrationInstallRow): AppProvider {
  return install.provider === 'slack' ? 'slack' : 'linear';
}

/** 8 % background / 32 % border badge formula; warning tone only for a broken install. */
const STATUS_TONE: Record<IntegrationInstallRow['status'], string> = {
  active: 'bg-muted border-border text-muted-foreground',
  reconnect: 'bg-warning/8 border-warning/32 text-warning-foreground',
};

const STATUS_LABEL: Record<IntegrationInstallRow['status'], string> = {
  active: 'Active',
  reconnect: 'Needs reconnect',
};

function relativeTime(ms: number): string {
  return formatRelativeTime(new Date(ms).toISOString());
}

function targetText(install: IntegrationInstallRow): string {
  if (install.target.thisMachine) return 'Events go to this machine';
  return `Events go to ${install.target.label ?? 'another machine'}`;
}

/** D-17: Linear user ids to the names the installs know (installers and allowlisted people). */
function knownNames(installs: readonly IntegrationInstallRow[] | null): Map<string, string> {
  const names = new Map<string, string>();
  for (const install of installs ?? []) {
    names.set(install.installer.id, install.installer.name);
    for (const user of install.allowlist) names.set(user.id, user.name);
  }
  return names;
}

/** A recorded Jira request was not allowed or not supported (PAN-6508 D-7), never "delegation is off". */
function dispositionText(request: IntegrationRequestRow): string {
  if (request.provider === 'jira') return 'Recorded; nothing ran. Open the issue in the dashboard';
  return request.disposition === 'dashboard' ? 'Recorded; delegation is off, so nothing ran' : 'Recorded; no handler ran it';
}

interface InstallActions {
  readonly installing: boolean;
  onReconnect(install: IntegrationInstallRow): void;
  onUninstall(install: IntegrationInstallRow): void;
  onInstalls(installs: readonly IntegrationInstallRow[]): void;
}

function InstallTitle({ install }: { install: IntegrationInstallRow }) {
  return (
    <div className="flex flex-wrap items-center gap-2 min-w-0">
      <span className="text-sm font-medium text-foreground break-words min-w-0">{install.workspaceName}</span>
      <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${STATUS_TONE[install.status]}`}>
        {STATUS_LABEL[install.status]}
      </span>
    </div>
  );
}

/** One person's Jira sign-in: the site, who signed in and on which machine. */
function JiraInstallRow({ install }: { install: IntegrationInstallRow }) {
  const machine = install.target.thisMachine ? 'this machine' : (install.target.label ?? 'another machine');
  return (
    <li data-install-id={install.workspaceId} className="px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <InstallTitle install={install} />
          <p className="text-xs text-muted-foreground mt-0.5 break-words">
            {install.jiraPerson === undefined ? `Jira sign-in on ${machine}` : `Jira sign-in of ${install.jiraPerson} on ${machine}`}
            {' · '}Connected {relativeTime(install.installedAt)}
          </p>
        </div>
        <button type="button" onClick={() => openSettingsSection('tracker-keys')} className={buttonClass}>
          Manage in Tracker Keys
        </button>
      </div>
    </li>
  );
}

function InstallRow({ install, showProvider, actions }: { install: IntegrationInstallRow; showProvider: boolean; actions: InstallActions }) {
  return (
    <li data-install-id={install.workspaceId} className="px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <InstallTitle install={install} />
          <p className="text-xs text-muted-foreground mt-0.5 break-words">
            {showProvider ? `${PROVIDER_NAMES[install.provider]} · ` : null}
            {targetText(install)}
            {' · '}Installed {relativeTime(install.installedAt)}
            {' · '}
            {install.installer.name} (always allowed)
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {install.status === 'reconnect' ? (
            <button type="button" title={APP_TEXT[appOf(install)].reconnectTitle} onClick={() => actions.onReconnect(install)} disabled={actions.installing} className={buttonClass}>
              Reconnect
            </button>
          ) : null}
          <button type="button" onClick={() => actions.onUninstall(install)} className={destructiveButtonClass}>
            Uninstall
          </button>
        </div>
      </div>
      <IntegrationAllowlist install={install} onInstalls={actions.onInstalls} />
      {install.provider === 'slack' ? <SlackChannelDefaults install={install} /> : null}
    </li>
  );
}

function RequestRow({ request, names }: { request: IntegrationRequestRow; names: Map<string, string> }) {
  const subject = request.subject;
  return (
    <li data-request-id={request.deliveryId} className="px-4 py-2 text-xs text-muted-foreground break-words">
      <span className="text-foreground">{relativeTime(request.at)}</span>
      {' · '}
      {request.action}
      {subject ? (
        <>
          {' · '}
          {subject.url ? (
            <a href={subject.url} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2">
              {subject.ref}
            </a>
          ) : (
            <span className="text-foreground">{subject.ref}</span>
          )}
        </>
      ) : null}
      {' · '}by {names.get(request.actorId) ?? request.actorId}
      {' · '}
      {dispositionText(request)}
    </li>
  );
}

function InstallsBody({ data, actions }: { data: IntegrationsResponse; actions: InstallActions }) {
  if (!data.directory.signedIn) {
    return <p className="text-xs text-muted-foreground px-4 py-3">Sign in to overdeck.ai to install the Linear or Slack app: run pan account login.</p>;
  }
  if (data.installs === null) {
    return <p className="text-xs text-warning-foreground px-4 py-3">{data.installsError?.message ?? 'The installs could not be read.'}</p>;
  }
  if (data.installs.length === 0) {
    return <p className="text-xs text-muted-foreground px-4 py-3">No Linear or Slack workspace has installed Overdeck yet.</p>;
  }
  const showProvider = data.installs.some((install) => install.provider === 'slack');
  return (
    <ul className="space-y-1">
      {data.installs.map((install) => {
        const key = `${install.provider}:${install.workspaceId}`;
        return install.provider === 'jira'
          ? <JiraInstallRow key={key} install={install} />
          : <InstallRow key={key} install={install} showProvider={showProvider} actions={actions} />;
      })}
    </ul>
  );
}

/** One line per app about what this machine does with its requests; the Linear one also when nothing is installed. */
function DelegationLines({ data }: { data: IntegrationsResponse }) {
  const slack = (data.installs ?? []).filter((install) => install.provider === 'slack');
  const showLinear = slack.length === 0 || (data.installs ?? []).some((install) => install.provider === 'linear');
  return (
    <>
      {showLinear ? (
        <p data-testid="integrations-delegation" className="text-xs text-muted-foreground px-4 pt-2 break-words">
          {data.delegation.linear
            ? 'Delegation is on on this machine.'
            : 'Delegation is off on this machine. Set integrations.linear.delegation: true in ~/.overdeck/config.yaml to run delegated issues.'}
        </p>
      ) : null}
      {slack.some((install) => install.target.thisMachine) ? (
        <p data-testid="integrations-slack-delegation" className="text-xs text-muted-foreground px-4 pt-2 break-words">
          {data.delegation.slack
            ? 'Slack requests run on this machine.'
            : 'Slack requests are off on this machine: they are recorded and nothing runs. Install Slack again from this machine, or set integrations.slack.delegation: true in ~/.overdeck/config.yaml.'}
        </p>
      ) : null}
    </>
  );
}

function IntegrationsBody({ data, actions }: { data: IntegrationsResponse; actions: InstallActions }) {
  const names = knownNames(data.installs);
  const recent = data.requests.slice(0, RECENT_REQUESTS_SHOWN);
  return (
    <>
      <InstallsBody data={data} actions={actions} />
      <DelegationLines data={data} />
      <h4 className="text-xs font-medium text-foreground px-4 pt-3">Recent requests</h4>
      {recent.length === 0 ? (
        <p className="text-xs text-muted-foreground px-4 py-2">No recorded requests.</p>
      ) : (
        <ul>
          {recent.map((request) => (
            <RequestRow key={request.deliveryId} request={request} names={names} />
          ))}
        </ul>
      )}
    </>
  );
}

/** The account's installs, this machine's delegation opt-ins and its recorded requests. */
export function IntegrationsPanel() {
  const queryClient = useQueryClient();
  const { data, error, isLoading } = useQuery({ queryKey: INTEGRATIONS_QUERY_KEY, queryFn: loadIntegrations });
  /** PAN-7000: the panel's observable load state, in the same order as the render branches below. */
  const panelState = isLoading ? 'loading' : error ? 'error' : data ? 'ready' : 'idle';
  const confirm = useConfirm();
  const [refreshing, setRefreshing] = useState(false);
  const [installing, setInstalling] = useState(false);
  /** D-11: shown when the browser blocked the new tab, until the URL expires. */
  const [fallback, setFallback] = useState<(IntegrationInstallUrlResponse & { readonly provider: AppProvider }) | null>(null);

  useEffect(() => {
    if (!fallback) return undefined;
    const timer = setTimeout(() => setFallback(null), Math.max(0, fallback.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [fallback]);

  /**
   * D-11: open the tab synchronously inside the click, so it is not blocked as a pop-up, then point
   * it at the install URL. The URL never reaches a toast or an error.
   */
  const handleInstall = async (provider: AppProvider) => {
    const tab = window.open('about:blank', '_blank');
    setInstalling(true);
    setFallback(null);
    let result: Awaited<ReturnType<typeof startInstall>> | null = null;
    let failure: string | null = null;
    try {
      result = await startInstall(provider);
      if (!isOk(result)) failure = apiError(result);
    } catch (err) {
      failure = (err as Error).message;
    }
    setInstalling(false);
    if (failure !== null || result === null || !isOk(result)) {
      tab?.close();
      toast.error(failure ?? 'Could not start the install');
      return;
    }
    // The server turned on Slack requests here: show it.
    if (provider === 'slack') void queryClient.invalidateQueries({ queryKey: INTEGRATIONS_QUERY_KEY });
    if (tab) {
      tab.opener = null;
      tab.location.href = result.body.url;
    } else {
      setFallback({ ...result.body, provider });
    }
  };

  const replaceInstalls = (installs: IntegrationsResponse['installs']) => {
    queryClient.setQueryData<IntegrationsResponse>(INTEGRATIONS_QUERY_KEY, (old) => (old ? { ...old, installs, installsError: null } : old));
  };

  const handleUninstall = async (install: IntegrationInstallRow) => {
    const confirmed = await confirm({
      title: `Uninstall Overdeck from ${install.workspaceName}?`,
      message: APP_TEXT[appOf(install)].uninstallMessage,
      confirmLabel: 'Uninstall',
      variant: 'destructive',
    });
    if (!confirmed) return;
    try {
      const result = await uninstallIntegration(install.provider, install.workspaceId);
      if (isOk(result)) replaceInstalls(result.body.installs);
      else toast.error(apiError(result));
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  const actions: InstallActions = {
    installing,
    onReconnect: (install) => void handleInstall(appOf(install)),
    onUninstall: (install) => void handleUninstall(install),
    onInstalls: replaceInstalls,
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const result = await fetchIntegrations(true);
      if (isOk(result)) queryClient.setQueryData(INTEGRATIONS_QUERY_KEY, result.body);
      else toast.error(apiError(result));
    } catch (err) {
      toast.error((err as Error).message);
    }
    setRefreshing(false);
  };

  return (
    <div {...settingsPlaceProps('anywhere-integrations')} data-component="anywhere-integrations-panel" data-state={panelState} className="scroll-mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('anywhere-integrations')}</h3>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void handleRefresh()} disabled={refreshing} className={buttonClass}>
            Refresh
          </button>
          {(['linear', 'slack'] as const).map((provider) => (
            <button
              key={provider}
              type="button"
              title={APP_TEXT[provider].installTitle}
              onClick={() => void handleInstall(provider)}
              disabled={installing}
              className={buttonClass}
            >
              Install {PROVIDER_NAMES[provider]}
            </button>
          ))}
        </div>
      </div>
      {fallback ? (
        <p className="text-xs text-muted-foreground px-4 pb-2 break-words">
          The browser blocked the new tab.{' '}
          <a href={fallback.url} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2">
            Continue to {PROVIDER_NAMES[fallback.provider]}
          </a>
        </p>
      ) : null}
      {isLoading ? (
        <p className="text-xs text-muted-foreground px-4 py-3">Loading integrations…</p>
      ) : error ? (
        <p className="text-xs text-destructive px-4 py-3 break-words">
          {error instanceof IntegrationsLoadError && error.status === 403
            ? 'This device cannot manage integrations. Open Settings on the machine itself.'
            : `Could not load integrations: ${(error as Error).message}`}
        </p>
      ) : data ? (
        <IntegrationsBody data={data} actions={actions} />
      ) : null}
    </div>
  );
}
