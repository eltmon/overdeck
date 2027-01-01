/**
 * The Jira box, above the rows of Settings → Tracker Keys (PAN-6924 WI-6, PAN-8217 WI-3).
 *
 * The box always shows, with one sentence about the Atlassian sign-in and a next step that works now:
 * the sign-in while overdeck.ai offers it, and the API token form (`JiraTokenForm`) in every state. Other
 * places in the app lead here with `requestJiraSetup`, which the box takes once it can act on it.
 *
 * Signing in happens on Atlassian's page in a new tab, which cannot report back, so this side watches
 * the account's list instead. **Connect Jira** opens the tab inside the click (a tab opened after an
 * `await` is blocked as a pop-up), remembers which sign-ins this machine has and when each was made,
 * and then points the tab at the single-use link. When this window gets the focus again, or on
 * **Check connection**, it reads the list fresh. Exactly one new or renewed sign-in is used at once
 * for a site that had nothing; several need a choice, and replacing an API token or another account
 * needs a confirmation. Cancelling that removes only a sign-in that did not exist before.
 *
 * After a sign-in to overdeck.ai that was started here, the box goes on by itself: it starts the Jira
 * sign-in and shows its link, because a tab opens only in a click, or it puts the focus into the form.
 *
 * The sign-in never shows a token here. Names come from Jira and render as React text only.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { useConfirm } from '../../DialogProvider';
import { formatRelativeTime } from '../../../lib/dashboard-utils';
import { type JiraSetupStep, type JiraTab, openJiraTab, takeJiraSetup, useJiraSetup } from '../../../lib/jiraSetup';
import { SignInArea } from '../anywhere/AccountCard';
import { ACCOUNT_QUERY_KEY, type AccountView, loadAccount } from '../anywhere/accountApi';
import { apiError, isOk, type ApiResult } from '../anywhere/anywhereApi';
import {
  activateJira,
  deletionDay,
  fetchIntegrations,
  INTEGRATIONS_QUERY_KEY,
  IntegrationsLoadError,
  loadIntegrations,
  startInstall,
  uninstallIntegration,
  type IntegrationInstallRow,
  type IntegrationsResponse,
  type JiraBindingsView,
  type JiraTokenKeys,
} from '../anywhere/integrationsApi';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';
import { JiraTokenForm, type JiraTokenValues } from './JiraTokenForm';

const BUTTON_BASE = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-muted transition-colors disabled:opacity-50';
const BUTTON = `${BUTTON_BASE} text-foreground`;
const DESTRUCTIVE_BUTTON = `${BUTTON_BASE} text-destructive`;
const PRIMARY_BUTTON = 'shrink-0 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors disabled:opacity-50';
/** Until overdeck.ai has said whether it offers the sign-in, ask this machine again this often. */
const AVAILABILITY_POLL_MS = 5_000;
/** After a sign-in to overdeck.ai, until this machine is connected with it. */
const ACCOUNT_POLL_MS = 2_000;
const CHECK_QUERY_KEY = ['jira-sign-in-check'] as const;

type BoundSite = JiraBindingsView['sites'][number];

/** A sign-in that was started here and has not come back yet. */
interface Waiting {
  /** Every Jira sign-in this machine had when it started, and when each was made. */
  readonly before: ReadonlyMap<string, number>;
  readonly expiresAt: number;
  /** The link to open by hand, when no tab was opened for it. */
  readonly url: string | null;
  /** The browser blocked the tab. */
  readonly blocked: boolean;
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

/** What the box says about the Atlassian sign-in, and with it which next step it offers. */
type Offer = 'checking' | 'offered' | 'not_offered' | 'no_answer' | 'signed_out' | 'unreadable';

/** The cached list, a fresh read of the availability while it is unknown, and the overdeck.ai account while signed out. */
function useJiraOffer(waitingForAccount: boolean) {
  const queryClient = useQueryClient();
  const accountSignedIn = (view: AccountView | undefined) => view?.signedIn === true && !view.tokenRejected;
  const list = useQuery({
    queryKey: INTEGRATIONS_QUERY_KEY,
    queryFn: loadIntegrations,
    retry: false,
    refetchInterval: (query) => {
      const current = query.state.data;
      if (!current) return false;
      if (current.directory.signedIn) return current.jiraSignIn === 'unknown' ? AVAILABILITY_POLL_MS : false;
      return waitingForAccount && accountSignedIn(queryClient.getQueryData(ACCOUNT_QUERY_KEY)) ? ACCOUNT_POLL_MS : false;
    },
  });
  const signedIn = list.data?.directory.signedIn === true;
  const unknown = signedIn && list.data?.jiraSignIn === 'unknown';
  // The server says "unknown" while its first read still runs, so ask once for an answer (D-3).
  const check = useQuery({
    queryKey: CHECK_QUERY_KEY,
    queryFn: async () => {
      const result = await fetchIntegrations(true);
      if (!isOk(result)) throw new IntegrationsLoadError(result.status, apiError(result));
      const { jiraSignIn } = result.body;
      queryClient.setQueryData<IntegrationsResponse>(INTEGRATIONS_QUERY_KEY, (old) => (old ? { ...old, jiraSignIn } : old));
      return jiraSignIn;
    },
    enabled: unknown,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const { data: account } = useQuery({
    queryKey: ACCOUNT_QUERY_KEY,
    queryFn: loadAccount,
    enabled: list.data !== undefined && !signedIn,
    refetchInterval: (query) => (query.state.data?.signIn.state === 'pending' ? 2000 : false),
  });
  const hasAccount = accountSignedIn(account);
  useEffect(() => {
    // The list still says signed out, so the account changed since it was read.
    if (hasAccount) void queryClient.invalidateQueries({ queryKey: INTEGRATIONS_QUERY_KEY });
  }, [hasAccount, queryClient]);

  const offer = ((): Offer => {
    if (!list.data) return list.error && !list.isFetching ? 'unreadable' : 'checking';
    if (!signedIn) return waitingForAccount && hasAccount ? 'checking' : 'signed_out';
    if (list.data.jiraSignIn === 'available') return 'offered';
    if (list.data.jiraSignIn === 'unavailable') return 'not_offered';
    return check.isFetching ? 'checking' : 'no_answer';
  })();
  return {
    data: list.data,
    error: list.error,
    offer,
    account,
    hasAccount,
    tryAgain: () => void (unknown ? check.refetch() : list.refetch()),
  };
}

interface JiraConnectionProps {
  /** The Jira fields that Settings holds; the token is masked. */
  readonly saved: JiraTokenKeys;
  /** The form saved these; the page must keep them. */
  onSaved(keys: JiraTokenKeys): void;
}

export function JiraConnection({ saved, onSaved }: JiraConnectionProps) {
  /** The sign-in to overdeck.ai was started here, so the box goes on by itself after it. */
  const [waitingForAccount, setWaitingForAccount] = useState(false);
  const [typed, setTyped] = useState<JiraTokenValues>({});
  const [formOpen, setFormOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const { data, error, offer, account, hasAccount, tryAgain } = useJiraOffer(waitingForAccount);
  const [seenSignIn, setSeenSignIn] = useState(account?.signIn.state);
  if (account && account.signIn.state !== seenSignIn) {
    setSeenSignIn(account.signIn.state);
    // A later sign-in, started elsewhere, must not go on here.
    if (account.signIn.state === 'failed') setWaitingForAccount(false);
  }
  const forbidden = error instanceof IntegrationsLoadError && error.status === 403;

  /** Shows the form with the focus in its first empty field; null keeps the site that it shows. */
  const showForm = (site: string | null) => {
    if (site !== null) setTyped((values) => ({ ...values, site }));
    setFormOpen(true);
    setFocusRequest((count) => count + 1);
  };

  if (forbidden) {
    return (
      <JiraBox>
        <DropRequest />
        <p className="mt-1 text-xs text-muted-foreground">This device cannot manage Jira sign-ins. Open Settings on the machine itself.</p>
      </JiraBox>
    );
  }
  // A token saved for a Data Center site is not what a Cloud sign-in would replace.
  const cloudToken = Boolean(saved.jira) && (!saved.jira_base_url || isCloudSite(saved.jira_base_url));
  const collapsed = offer === 'offered';
  return (
    <JiraBox>
      {data
        ? (
            <JiraPanel
              data={data}
              offer={offer}
              cloudToken={cloudToken}
              account={hasAccount ? undefined : account}
              goOn={waitingForAccount}
              onAccountStart={() => setWaitingForAccount(true)}
              onWentOn={() => setWaitingForAccount(false)}
              onTryAgain={tryAgain}
              onShowForm={showForm}
            />
          )
        : (
            <>
              {offer === 'unreadable' && <UnreadableRequest onShowForm={showForm} />}
              <OfferText offer={offer} cloudToken={cloudToken} onTryAgain={tryAgain} />
            </>
          )}
      {/* One element for every state, so that what was typed and a running check survive a change of the state. */}
      <details open={!collapsed || formOpen} className="mt-3">
        <summary
          className={collapsed ? 'cursor-pointer text-xs text-muted-foreground hover:text-foreground' : 'hidden'}
          onClick={(event) => {
            event.preventDefault();
            setFormOpen(!formOpen);
          }}
        >
          Use an API token
        </summary>
        {/* In use, so it stays open when the sign-in turns out to be offered. */}
        <div onFocus={() => setFormOpen(true)}>
          <JiraTokenForm
            typed={typed}
            onTyped={(patch) => setTyped((values) => ({ ...values, ...patch }))}
            saved={saved}
            bindings={data?.jiraBindings ?? null}
            focusRequest={focusRequest}
            onSaved={(keys) => {
              setWaitingForAccount(false);
              onSaved(keys);
            }}
          />
        </div>
      </details>
    </JiraBox>
  );
}

function JiraBox({ children }: { children: ReactNode }) {
  return (
    <div {...settingsPlaceProps('tracker-keys-connect-jira')} data-component="jira-connection" className="mb-4 scroll-mt-4 rounded-lg border border-border bg-card p-4">
      <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('tracker-keys-connect-jira')}</h3>
      {children}
    </div>
  );
}

/** Calls `act` once for a request that waits or comes; after the effect, because it changes the box. */
function useSetupRequest(act: (step: JiraSetupStep, site: string | null, tab: JiraTab | null) => void): void {
  const waiting = useJiraSetup((state) => state.request);
  const latest = useRef(act);
  useEffect(() => {
    latest.current = act;
  });
  useEffect(() => {
    if (waiting === null) return;
    queueMicrotask(() => {
      const request = takeJiraSetup();
      if (request !== null) latest.current(request.step, request.site, request.tab);
    });
  }, [waiting]);
}

/** This device may do nothing here, so a tab that was opened for it closes again. */
function DropRequest() {
  useSetupRequest((_step, _site, tab) => tab?.close());
  return null;
}

/** Without the list no sign-in can start; the form still works. */
function UnreadableRequest({ onShowForm }: { onShowForm: (site: string | null) => void }) {
  useSetupRequest((_step, site, tab) => {
    tab?.close();
    onShowForm(site);
  });
  return null;
}

const OFFER_TEXT: Readonly<Record<Exclude<Offer, 'offered'>, string>> = {
  checking: 'Checking whether overdeck.ai offers the Jira sign-in…',
  not_offered: 'overdeck.ai does not offer the Jira sign-in at the moment. Use an API token.',
  no_answer: 'overdeck.ai did not answer, so the Jira sign-in cannot start now.',
  signed_out: 'Use an API token, or sign in to overdeck.ai to use your Atlassian sign-in.',
  unreadable: 'The Jira sign-ins could not be read.',
};

function OfferText({ offer, cloudToken, onTryAgain }: { offer: Offer; cloudToken: boolean; onTryAgain: () => void }) {
  const offered = cloudToken
    ? 'This machine uses a Jira API token, which Atlassian expires within a year. Connect Jira to sign in with your Atlassian account instead.'
    : 'Sign in with your Atlassian account. Overdeck then reads and changes issues as you.';
  return (
    <>
      <p className="mt-1 text-xs text-muted-foreground">{offer === 'offered' ? offered : OFFER_TEXT[offer]}</p>
      {(offer === 'no_answer' || offer === 'unreadable') && (
        <button type="button" className={`mt-2 ${BUTTON}`} onClick={onTryAgain}>
          Try again
        </button>
      )}
    </>
  );
}

interface JiraPanelProps {
  readonly data: IntegrationsResponse;
  readonly offer: Offer;
  readonly cloudToken: boolean;
  /** The overdeck.ai account while it still needs a sign-in. */
  readonly account: AccountView | undefined;
  /** Go on with Jira as soon as the offer is known. */
  readonly goOn: boolean;
  onAccountStart(): void;
  onWentOn(): void;
  onTryAgain(): void;
  onShowForm(site: string | null): void;
}

function JiraPanel({ data, offer, cloudToken, account, goOn, onAccountStart, onWentOn, onTryAgain, onShowForm }: JiraPanelProps) {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [choices, setChoices] = useState<readonly IntegrationInstallRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [accountFocusRequest, setAccountFocusRequest] = useState(0);
  /** One check at a time, a confirmation included, so a focus event cannot start a second one. */
  const checking = useRef(false);

  const available = offer === 'offered';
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

  /** Starts the sign-in for `site`. Without a tab, or when the browser blocked it, the link shows. */
  const connect = async (tab: JiraTab | null, site: string | null) => {
    setNote(null);
    setChoices([]);
    const current = await readFresh();
    const link = current?.jiraSignIn === 'available' ? await run(() => startInstall('jira')) : null;
    if (current === null || link === null) {
      tab?.close();
      // A refused start also changes what the list says about the offer.
      void queryClient.invalidateQueries({ queryKey: INTEGRATIONS_QUERY_KEY });
      onShowForm(site);
      return;
    }
    const opened = tab?.go(link.url) ?? false;
    setWaiting({
      before: new Map(ownGrants(current).map((grant) => [grant.workspaceId, grant.installedAt])),
      expiresAt: link.expiresAt,
      url: opened ? null : link.url,
      blocked: tab !== null && !opened,
    });
  };

  useSetupRequest((step, site, tab) => {
    if (step === 'sign_in') void connect(tab, site);
    else if (step === 'token') onShowForm(site);
    else setAccountFocusRequest((count) => count + 1);
  });

  const known = offer === 'offered' || offer === 'not_offered' || offer === 'no_answer';
  useEffect(() => {
    if (!goOn || !known) return undefined;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      onWentOn();
      // A site with a sign-in works again now that the machine is signed in.
      if (sites.some((entry) => entry.state === 'selected')) return;
      if (available) void connect(null, null);
      else onShowForm(null);
    });
    return () => {
      cancelled = true;
    };
    // Only the change to a known offer counts, not the functions of each render.
  }, [goOn, known]);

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

  const removeUnused = async (grant: IntegrationInstallRow) => {
    const result = await run(() => uninstallIntegration('jira', grant.workspaceId));
    if (result !== null) update({ installs: result.installs });
  };

  return (
    <>
      {(offer !== 'offered' || (sites.length === 0 && waiting === null)) && <OfferText offer={offer} cloudToken={cloudToken} onTryAgain={onTryAgain} />}
      {offer === 'signed_out' && account && <AccountSignIn account={account} focusRequest={accountFocusRequest} onStart={onAccountStart} />}
      {available && (
        <button type="button" className={`mt-2 ${sites.length === 0 ? PRIMARY_BUTTON : BUTTON}`} disabled={busy} onClick={() => void connect(openJiraTab(), null)}>
          {sites.length === 0 ? settingsPlaceLabel('tracker-keys-connect-jira') : 'Connect another site'}
        </button>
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
              offered={available}
              onReconnect={() => void connect(openJiraTab(), entry.site)}
              onDisconnect={() => void disconnect(entry)}
              onUseToken={() => onShowForm(entry.site)}
            />
          ))}
        </ul>
      )}

      {waiting !== null && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-muted-foreground">
            {waiting.blocked && 'The browser blocked the new tab. '}
            {waiting.url !== null && <><AtlassianLink url={waiting.url} />{'. '}</>}
            Choose one site on the Atlassian page and approve access, then come back here.{' '}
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
    </>
  );
}

/** The next press of the person, so it takes the focus when it appears. */
function AtlassianLink({ url }: { url: string }) {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => link.current?.focus(), [url]);
  return (
    <a ref={link} href={url} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-2">
      Continue to Atlassian
    </a>
  );
}

/** The same sign-in to overdeck.ai as in Settings → Anywhere, finished in place. */
function AccountSignIn({ account, focusRequest, onStart }: { account: AccountView; focusRequest: number; onStart: () => void }) {
  const area = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusRequest > 0) area.current?.querySelector<HTMLElement>('button, a')?.focus();
  }, [focusRequest]);
  return (
    <div ref={area} className="mt-2 space-y-2">
      {account.signIn.state === 'failed' && account.signIn.message && <p role="alert" className="text-xs text-destructive">{account.signIn.message}</p>}
      <SignInArea account={account} onStart={onStart} />
    </div>
  );
}

interface SiteRowProps {
  readonly entry: BoundSite;
  readonly data: IntegrationsResponse;
  readonly busy: boolean;
  /** overdeck.ai offers the sign-in now. */
  readonly offered: boolean;
  onReconnect(): void;
  onDisconnect(): void;
  onUseToken(): void;
}

function SiteRow({ entry, data, busy, offered, onReconnect, onDisconnect, onUseToken }: SiteRowProps) {
  const grant = ownGrants(data).find((candidate) => candidate.workspaceId === entry.workspaceId);
  const day = grant === undefined ? null : deletionDay(grant);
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
        {day !== null && <p className="mt-0.5 text-xs text-muted-foreground">Reconnect by {day}. After that, overdeck.ai deletes this sign-in.</p>}
        {unknown && <p className="mt-0.5 text-xs text-muted-foreground">{data.installsError?.message ?? 'overdeck.ai could not be reached.'}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {failed && offered && (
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
              {grant.status !== 'active' && (
                <span className="text-muted-foreground"> · no longer works{deletionDay(grant) === null ? '' : `, deleted on ${deletionDay(grant)}`}</span>
              )}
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
