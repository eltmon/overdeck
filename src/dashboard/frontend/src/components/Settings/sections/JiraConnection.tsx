/**
 * Connect Jira, above the rows of Settings → Tracker Keys (PAN-6924 WI-6).
 *
 * Signing in happens on Atlassian's page in a new tab, which cannot report back, so this side watches
 * the account's list instead. **Connect Jira** opens the tab inside the click (a tab opened after an
 * `await` is blocked as a pop-up), remembers which sign-ins this machine has and when each was made,
 * and then points the tab at the single-use link. When this window gets the focus again, or on
 * **Check connection**, it reads the list fresh. Exactly one new or renewed sign-in is used at once
 * for a site that had nothing; several need a choice, and replacing an API token or another account
 * needs a confirmation. Cancelling that removes only a sign-in that did not exist before.
 *
 * Nothing here ever sees a token. Names come from Jira and render as React text only.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useConfirm } from '../../DialogProvider';
import { formatRelativeTime } from '../../../lib/dashboard-utils';
import { SignInArea } from '../anywhere/AccountCard';
import { ACCOUNT_QUERY_KEY, loadAccount } from '../anywhere/accountApi';
import { apiError, isOk, type ApiResult } from '../anywhere/anywhereApi';
import {
  activateJira,
  fetchIntegrations,
  INTEGRATIONS_QUERY_KEY,
  IntegrationsLoadError,
  loadIntegrations,
  putJiraSiteOnToken,
  startInstall,
  uninstallIntegration,
  type IntegrationInstallRow,
  type IntegrationsResponse,
  type JiraBindingsView,
} from '../anywhere/integrationsApi';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

const BUTTON_BASE = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-muted transition-colors disabled:opacity-50';
const BUTTON = `${BUTTON_BASE} text-foreground`;
const DESTRUCTIVE_BUTTON = `${BUTTON_BASE} text-destructive`;
const PRIMARY_BUTTON = 'shrink-0 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors disabled:opacity-50';
/** Until overdeck.ai has said whether it offers the sign-in, ask this machine again this often. */
const AVAILABILITY_POLL_MS = 5_000;

type BoundSite = JiraBindingsView['sites'][number];

/** A sign-in that was started here and has not come back yet. */
interface Waiting {
  /** Every Jira sign-in this machine had when it started, and when each was made. */
  readonly before: ReadonlyMap<string, number>;
  readonly expiresAt: number;
  /** The link to open by hand, when the browser blocked the new tab. */
  readonly url: string | null;
}

/** The Jira sign-ins made on this machine; only these can be used here. */
function ownGrants(data: IntegrationsResponse): readonly IntegrationInstallRow[] {
  return (data.installs ?? []).filter((install) => install.provider === 'jira' && install.target.thisMachine && install.jira !== undefined);
}

const siteOf = (grant: IntegrationInstallRow): string => grant.jira?.site ?? grant.workspaceName;
const hostOf = (site: string): string => site.replace(/^https?:\/\//, '');

function isCloudSite(site: string): boolean {
  try {
    return new URL(site).hostname.toLowerCase().endsWith('.atlassian.net');
  } catch {
    return false;
  }
}

/** A request's body, or null after showing why it failed. It never rejects. */
async function bodyOrToast<T>(call: () => Promise<ApiResult<T>>): Promise<T | null> {
  try {
    const result = await call();
    if (isOk(result)) return result.body;
    toast.error(apiError(result));
  } catch (err) {
    toast.error((err as Error).message);
  }
  return null;
}

interface JiraConnectionProps {
  /** An API token is configured, and the site it was saved for, if any. */
  readonly hasToken: boolean;
  readonly tokenSite: string | null;
}

export function JiraConnection({ hasToken, tokenSite }: JiraConnectionProps) {
  const { data, error } = useQuery({
    queryKey: INTEGRATIONS_QUERY_KEY,
    queryFn: loadIntegrations,
    retry: false,
    refetchInterval: (query) => (query.state.data?.directory.signedIn && query.state.data.jiraSignIn === 'unknown' ? AVAILABILITY_POLL_MS : false),
  });
  if (error instanceof IntegrationsLoadError && error.status === 403) {
    return <p className="mb-4 text-xs text-muted-foreground">This device cannot manage Jira sign-ins. Open Settings on the machine itself.</p>;
  }
  if (!data) return null;
  // A token saved for a Data Center site is not what a Cloud sign-in would replace.
  const cloudToken = hasToken && (!tokenSite || isCloudSite(tokenSite));
  return <JiraPanel data={data} cloudToken={cloudToken} />;
}

function JiraPanel({ data, cloudToken }: { data: IntegrationsResponse; cloudToken: boolean }) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [choices, setChoices] = useState<readonly IntegrationInstallRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** One check at a time, a confirmation included, so a focus event cannot start a second one. */
  const checking = useRef(false);

  const { signedIn } = data.directory;
  const available = data.jiraSignIn === 'available';
  const sites = data.jiraBindings?.sites ?? [];
  const selectedIds = new Set(sites.map((entry) => entry.workspaceId));
  const unused = ownGrants(data).filter((grant) => !selectedIds.has(grant.workspaceId) && !choices.includes(grant));

  const update = (patch: Partial<IntegrationsResponse>) => {
    queryClient.setQueryData<IntegrationsResponse>(INTEGRATIONS_QUERY_KEY, (old) => (old ? { ...old, ...patch } : old));
    void queryClient.invalidateQueries({ queryKey: ['tracker-status'] });
  };

  const run = async <T,>(call: () => Promise<ApiResult<T>>): Promise<T | null> => {
    setBusy(true);
    const body = await bodyOrToast(call);
    setBusy(false);
    return body;
  };

  const readFresh = async (): Promise<IntegrationsResponse | null> => {
    const body = await run(() => fetchIntegrations(true));
    if (body === null) return null;
    queryClient.setQueryData(INTEGRATIONS_QUERY_KEY, body);
    if (body.installs !== null) return body;
    toast.error(body.installsError?.message ?? 'The Jira sign-ins could not be read.');
    return null;
  };

  /** Uses `grant` for its site, after a confirmation when that replaces a token or another account. */
  const adopt = async (grant: IntegrationInstallRow, current: IntegrationsResponse, isNew: boolean) => {
    const site = siteOf(grant);
    const bound = current.jiraBindings?.sites.find((entry) => entry.site === site);
    const previousId = bound?.workspaceId ?? null;
    const replacesAccount = previousId !== null && previousId !== grant.workspaceId;
    const replacesToken = bound === undefined && cloudToken;
    const name = grant.jiraPerson;
    const who = name ?? (isNew ? 'the Atlassian account you just approved' : 'the account of this sign-in');
    if (replacesAccount || replacesToken) {
      const confirmed = await confirm({
        title: name === undefined ? `Use this sign-in for ${hostOf(site)}?` : `Use ${name} for ${hostOf(site)}?`,
        message: replacesAccount
          ? `Overdeck will read and change issues on ${hostOf(site)} as ${who} instead of the account it uses now.`
          : `Overdeck will read and change issues on ${hostOf(site)} as ${who} instead of with your Jira API token. The token stays saved.`,
        confirmLabel: 'Use this account',
      });
      if (!confirmed) {
        // The choice was not to change anything, so a sign-in that did not exist before goes away again.
        if (isNew) {
          const removed = await run(() => uninstallIntegration('jira', grant.workspaceId));
          if (removed !== null) update({ installs: removed.installs });
        }
        setNote(`${hostOf(site)} was left as it was.`);
        return;
      }
    }
    const activated = await run(() => activateJira(grant.workspaceId, previousId));
    if (activated === null) {
      await readFresh();
      return;
    }
    update({ jiraBindings: activated.jiraBindings });
    setNote(name === undefined ? `${hostOf(site)} is connected.` : `${hostOf(site)} is connected as ${name}.`);
  };

  /** One look at the list for the sign-in in `started`. */
  const lookFor = async (started: Waiting, asked: boolean) => {
    const current = await readFresh();
    if (current === null) return;
    const changed = ownGrants(current).filter((grant) => grant.status === 'active' && started.before.get(grant.workspaceId) !== grant.installedAt);
    const [only, ...others] = changed;
    if (only === undefined) {
      if (Date.now() >= started.expiresAt) {
        setWaiting(null);
        setNote(`The sign-in link expired. Choose ${settingsPlaceLabel('tracker-keys-connect-jira')} to start again.`);
      } else if (asked) {
        setNote('No new sign-in yet. Finish on the Atlassian page, then check again.');
      }
      return;
    }
    setWaiting(null);
    setNote(null);
    if (others.length > 0) setChoices(changed);
    else await adopt(only, current, !started.before.has(only.workspaceId));
  };

  const check = async (asked: boolean) => {
    if (waiting === null || checking.current) return;
    checking.current = true;
    await lookFor(waiting, asked);
    checking.current = false;
  };

  useEffect(() => {
    if (waiting === null) return undefined;
    const onFocus = () => void check(false);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  });

  const connect = async () => {
    const tab = window.open('about:blank', '_blank');
    setNote(null);
    setChoices([]);
    const current = await readFresh();
    const link = current === null ? null : await run(() => startInstall('jira'));
    if (current === null || link === null) {
      tab?.close();
      return;
    }
    setWaiting({
      before: new Map(ownGrants(current).map((grant) => [grant.workspaceId, grant.installedAt])),
      expiresAt: link.expiresAt,
      url: tab ? null : link.url,
    });
    if (tab) {
      tab.opener = null;
      tab.location.href = link.url;
    }
  };

  const disconnect = async (entry: BoundSite) => {
    if (entry.workspaceId === null) return;
    const { workspaceId } = entry;
    const confirmed = await confirm({
      title: `Disconnect ${hostOf(entry.site)}?`,
      message:
        'Overdeck deletes its copy of this sign-in and stops using the site until you reconnect it. To also withdraw the approval at Atlassian, remove Overdeck under Connected apps in your Atlassian account.',
      confirmLabel: 'Disconnect',
      variant: 'destructive',
    });
    if (!confirmed) return;
    const result = await run(() => uninstallIntegration('jira', workspaceId));
    if (result === null) return;
    update({ installs: result.installs });
    await queryClient.invalidateQueries({ queryKey: INTEGRATIONS_QUERY_KEY });
  };

  const backToToken = async (entry: BoundSite) => {
    const result = await run(() => putJiraSiteOnToken(entry.site, entry.workspaceId));
    if (result === null) return;
    update({ jiraBindings: result.jiraBindings });
    setNote(cloudToken ? `${hostOf(entry.site)} uses your API token again.` : `${hostOf(entry.site)} needs an API token now. Fill in the Jira rows below.`);
  };

  const removeUnused = async (grant: IntegrationInstallRow) => {
    const result = await run(() => uninstallIntegration('jira', grant.workspaceId));
    if (result !== null) update({ installs: result.installs });
  };

  const nothingToShow = signedIn && !available && sites.length === 0 && unused.length === 0 && waiting === null && note === null && data.jiraBindings !== null;
  if (nothingToShow) return null;

  return (
    <div data-component="jira-connection" className="mb-4 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">Jira Cloud</h3>
        {signedIn && available && (
          <button type="button" {...settingsPlaceProps('tracker-keys-connect-jira')} className={sites.length === 0 ? PRIMARY_BUTTON : BUTTON} disabled={busy} onClick={() => void connect()}>
            {sites.length === 0 ? settingsPlaceLabel('tracker-keys-connect-jira') : 'Connect another site'}
          </button>
        )}
      </div>

      {!signedIn && <SignedOut />}
      {signedIn && available && sites.length === 0 && waiting === null && (
        <p className="mt-1 text-xs text-muted-foreground">
          {cloudToken
            ? 'This machine uses a Jira API token, which Atlassian expires within a year. Connect Jira to sign in with your Atlassian account instead.'
            : 'Sign in with your Atlassian account. Overdeck then reads and changes issues as you.'}
        </p>
      )}
      {data.jiraBindings === null && (
        <p className="mt-2 text-xs text-warning-foreground">
          Overdeck cannot read which Jira sign-in each site uses. Delete integrations/jira-sites.json in your Overdeck home, then connect Jira again.
        </p>
      )}

      {sites.length > 0 && (
        <ul className="mt-2 space-y-1">
          {sites.map((entry) => (
            <SiteRow
              key={entry.site}
              entry={entry}
              data={data}
              busy={busy}
              onReconnect={() => void connect()}
              onDisconnect={() => void disconnect(entry)}
              onUseToken={() => void backToToken(entry)}
            />
          ))}
        </ul>
      )}

      {waiting !== null && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-muted-foreground">
            {waiting.url === null ? 'Choose one site on the Atlassian page and approve access, then come back here.' : 'The browser blocked the new tab. '}
            {waiting.url !== null && (
              <a href={waiting.url} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2">
                Continue to Atlassian
              </a>
            )}{' '}
            If Atlassian says an administrator must approve the app, ask yours, then connect again.
          </p>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => void check(true)}>
            Check connection
          </button>
        </div>
      )}

      {choices.length > 0 && (
        <GrantList
          title="More than one Jira sign-in changed. Choose the one to use:"
          grants={choices}
          busy={busy}
          onUse={(grant) => {
            setChoices([]);
            void adopt(grant, data, false);
          }}
        />
      )}
      {unused.length > 0 && waiting === null && (
        <GrantList
          title="Signed in, but not used by this machine:"
          grants={unused}
          busy={busy}
          onUse={(grant) => void adopt(grant, data, false)}
          onRemove={(grant) => void removeUnused(grant)}
        />
      )}
      {note !== null && <p role="status" className="mt-2 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

/** Why an account is needed, and the same sign-in as Settings → Anywhere, finished in place. */
function SignedOut() {
  const queryClient = useQueryClient();
  const { data: account } = useQuery({
    queryKey: ACCOUNT_QUERY_KEY,
    queryFn: loadAccount,
    refetchInterval: (query) => (query.state.data?.signIn.state === 'pending' ? 2000 : false),
  });
  const accountSignedIn = account?.signedIn === true;
  useEffect(() => {
    // The panel still says signed out, so the account changed since it was read.
    if (accountSignedIn) void queryClient.invalidateQueries({ queryKey: INTEGRATIONS_QUERY_KEY });
  }, [accountSignedIn, queryClient]);
  return (
    <div className="mt-1 space-y-2">
      <p className="text-xs text-muted-foreground">
        Jira Cloud can use your Atlassian sign-in instead of an API token. overdeck.ai keeps that sign-in fresh, so it needs a free overdeck.ai account.
      </p>
      {account && !accountSignedIn && <SignInArea account={account} />}
    </div>
  );
}

interface SiteRowProps {
  readonly entry: BoundSite;
  readonly data: IntegrationsResponse;
  readonly busy: boolean;
  onReconnect(): void;
  onDisconnect(): void;
  onUseToken(): void;
}

function SiteRow({ entry, data, busy, onReconnect, onDisconnect, onUseToken }: SiteRowProps) {
  const grant = ownGrants(data).find((candidate) => candidate.workspaceId === entry.workspaceId);
  const { signedIn } = data.directory;
  const signedOut = entry.state === 'selected' && !signedIn;
  const unknown = entry.state === 'selected' && signedIn && data.installs === null;
  const connected = entry.state === 'selected' && signedIn && grant?.status === 'active' && !entry.refused;
  const failed = !unknown && !connected;
  const label = signedOut ? 'Signed out' : unknown ? 'Not checked' : connected ? 'Connected' : entry.state === 'disconnected' ? 'Disconnected' : 'Needs reconnect';
  return (
    <li data-jira-site={entry.site} className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-words text-sm text-foreground">{hostOf(entry.site)}</span>
          <span
            className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${
              failed ? 'badge-bg-warning badge-border-warning text-warning-foreground' : 'border-border bg-muted text-muted-foreground'
            }`}
          >
            {label}
          </span>
        </div>
        {grant?.jiraPerson !== undefined && <p className="mt-0.5 break-words text-xs text-muted-foreground">Signed in as {grant.jiraPerson}</p>}
        {unknown && <p className="mt-0.5 text-xs text-muted-foreground">{data.installsError?.message ?? 'overdeck.ai could not be reached.'}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {failed && signedIn && (
          <button type="button" className={BUTTON} disabled={busy} onClick={onReconnect}>
            Reconnect
          </button>
        )}
        {failed && (
          <button type="button" className={BUTTON} disabled={busy} onClick={onUseToken}>
            Use an API token instead
          </button>
        )}
        {entry.state === 'selected' && signedIn && !unknown && (
          <button type="button" className={DESTRUCTIVE_BUTTON} disabled={busy} onClick={onDisconnect}>
            Disconnect
          </button>
        )}
      </div>
    </li>
  );
}

interface GrantListProps {
  readonly title: string;
  readonly grants: readonly IntegrationInstallRow[];
  readonly busy: boolean;
  onUse(grant: IntegrationInstallRow): void;
  onRemove?(grant: IntegrationInstallRow): void;
}

function GrantList({ title, grants, busy, onUse, onRemove }: GrantListProps) {
  return (
    <div className="mt-3">
      <p className="text-xs text-muted-foreground">{title}</p>
      <ul className="space-y-1">
        {grants.map((grant) => (
          <li key={grant.workspaceId} className="flex flex-wrap items-center justify-between gap-2 py-1">
            <span className="min-w-0 break-words text-xs text-foreground">
              {grant.jiraPerson === undefined
                ? `Sign-in from ${formatRelativeTime(new Date(grant.installedAt).toISOString())} on ${hostOf(siteOf(grant))}`
                : `${grant.jiraPerson} on ${hostOf(siteOf(grant))}`}
              {grant.status !== 'active' && <span className="text-muted-foreground"> · no longer works</span>}
            </span>
            <span className="flex gap-2">
              {grant.status === 'active' && (
                <button type="button" className={BUTTON} disabled={busy} onClick={() => onUse(grant)}>
                  Use this sign-in
                </button>
              )}
              {onRemove && (
                <button type="button" className={BUTTON} disabled={busy} onClick={() => onRemove(grant)}>
                  Remove
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
