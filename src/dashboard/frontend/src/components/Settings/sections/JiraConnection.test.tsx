/** PAN-6924 WI-6 and PAN-8217 WI-3: the Jira box, against a mocked dashboard that holds the account's sign-ins and this machine's choices. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestJiraSetup, takeJiraSetup } from '../../../lib/jiraSetup';
import { MissingTrackerKeysBanner } from '../../../App/AppHealthHosts';
import { DialogProvider } from '../../DialogProvider';
import type { IntegrationInstallRow, IntegrationsResponse, JiraBindingsView } from '../anywhere/integrationsApi';
import { JiraConnection } from './JiraConnection';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

const A = 'https://acme.atlassian.net';
const B = 'https://beta.atlassian.net';
const LINK = 'https://overdeck.ai/i/jira/install?state=x';
const grant = (id: string, over: Partial<IntegrationInstallRow> = {}, site = A): IntegrationInstallRow => ({
  provider: 'jira', workspaceId: id, workspaceName: site, environmentId: 'env', status: 'active', installedAt: 1,
  installer: { id, name: 'Jira user' }, allowlist: [], jira: { site, cloudId: 'cloud' }, target: { thisMachine: true, label: 'desk' },
  jiraPerson: `Person ${id}`, ...over,
});

let server: IntegrationsResponse;
let calls: Array<{ method: string; path: string; body: unknown }>;
let installAnswer: { status: number; body: unknown };
/** The status of GET /api/anywhere/integrations; what `?fresh=1` changes before it answers; the account. */
let listStatus: number;
let onFresh: () => void | Promise<void>;
let account: Record<string, unknown>;
let tokenAnswer: { status: number; body: unknown };
let trackerStatus: unknown;
let tab: { opener: unknown; location: { href: string }; close: ReturnType<typeof vi.fn> };
const mutations = () => calls.filter((call) => call.method !== 'GET');
const bind = (site: string, workspaceId: string | null) => {
  const others = (server.jiraBindings as JiraBindingsView).sites.filter((entry) => entry.site !== site);
  server = { ...server, jiraBindings: { defaultSite: site, sites: [...others, { site, state: workspaceId === null ? 'disconnected' : 'selected', workspaceId, refused: false }] } };
};
/** What happened on Atlassian's page: these sign-ins now exist, newer than any before. */
const approve = (...grants: IntegrationInstallRow[]) => {
  server = { ...server, installs: [...(server.installs ?? []).filter((old) => !grants.some((next) => next.workspaceId === old.workspaceId)), ...grants.map((next) => ({ ...next, installedAt: 2 }))] };
};

beforeEach(() => {
  toastError.mockReset();
  calls = [];
  installAnswer = { status: 200, body: { url: LINK, expiresAt: Date.now() + 900_000 } };
  listStatus = 200;
  onFresh = () => undefined;
  account = { signedIn: false, githubLogin: null, manageUrl: null, plan: null, tokenRejected: false, relay: null, canSignIn: true, accountError: null, signIn: { state: 'idle', authorizeUrl: null, message: null } };
  tokenAnswer = { status: 200, body: { site: A, name: 'Ada', keys: {} } };
  trackerStatus = { primary: 'linear', configured: [] };
  takeJiraSetup();
  server = {
    directory: { signedIn: true, state: 'online' }, environmentId: 'env', installs: [], installsError: null, requests: [],
    delegation: { linear: false }, jiraSignIn: 'available', jiraBindings: { defaultSite: null, sites: [] },
  };
  tab = { opener: {}, location: { href: 'about:blank' }, close: vi.fn() };
  vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>);
    calls.push({ method, path: input, body });
    if (input.startsWith('/api/account')) {
      if (method === 'POST') account = { ...account, signIn: { state: 'pending', authorizeUrl: 'https://overdeck.ai/authorize', message: null } };
      return Response.json(method === 'POST' ? { authorizeUrl: 'https://overdeck.ai/authorize' } : account);
    }
    if (input === '/api/tracker-status') return Response.json(trackerStatus);
    if (input === '/api/trackers/jira/token') return Response.json(tokenAnswer.body, { status: tokenAnswer.status });
    if (input.endsWith('/install')) return Response.json(installAnswer.body, { status: installAnswer.status });
    if (input.endsWith('/jira/activate')) {
      const picked = server.installs?.find((install) => install.workspaceId === body?.['workspaceId']);
      bind(picked?.jira?.site ?? '', String(body?.['workspaceId']));
      return Response.json({ jiraBindings: server.jiraBindings });
    }
    if (method === 'DELETE') {
      const id = input.split('/').at(-1);
      const used = (server.jiraBindings as JiraBindingsView).sites.find((entry) => entry.workspaceId === id);
      server = { ...server, installs: (server.installs ?? []).filter((install) => install.workspaceId !== id) };
      if (used) bind(used.site, null);
      return Response.json({ installs: server.installs });
    }
    if (input.endsWith('?fresh=1')) await onFresh();
    return listStatus === 200 ? Response.json(server) : Response.json({ error: 'refused' }, { status: listStatus });
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderPanel(props: { hasToken?: boolean; tokenSite?: string | null } = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider><JiraConnection saved={{ ...(props.hasToken ? { jira: '••••••••' } : {}), ...(props.tokenSite ? { jira_base_url: props.tokenSite } : {}) }} onSaved={() => undefined} /></DialogProvider>
    </QueryClientProvider>,
  );
}
const row = async (site: string) => within(await waitFor(() => {
  const found = document.querySelector(`[data-jira-site="${site}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no row for ${site}`);
  return found;
}));
async function connect(name = 'Connect Jira') {
  await userEvent.click(await screen.findByRole('button', { name }));
  await screen.findByRole('button', { name: 'Check connection' });
}
const tokenForm = () => {
  const details = document.querySelector<HTMLDetailsElement>('[data-component="jira-connection"] details');
  if (!details) throw new Error('no token form');
  return { open: details.open, collapsible: !details.querySelector('summary')?.classList.contains('hidden'), ...within(details) };
};
const comeBack = () => act(async () => { window.dispatchEvent(new Event('focus')); });

describe('JiraConnection (PAN-6924 WI-6)', () => {
  it('opens Atlassian in the click and uses the one new sign-in on return', async () => {
    renderPanel();
    await connect();
    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(tab.location.href).toBe(LINK);
    expect(tab.opener).toBeNull();
    approve(grant('ada'));
    await comeBack();
    const site = await row(A);
    expect(site.getByText('Connected')).toBeInTheDocument();
    expect(site.getByText('Signed in as Person ada')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('acme.atlassian.net is connected as Person ada.');
    expect(mutations()).toEqual([
      { method: 'POST', path: '/api/anywhere/integrations/install', body: { provider: 'jira' } },
      { method: 'POST', path: '/api/anywhere/integrations/jira/activate', body: { workspaceId: 'ada', expectedPreviousId: null } },
    ]);
    expect(screen.queryByRole('button', { name: 'Check connection' })).toBeNull();
  });

  it('cancel leaves the current token in use and removes the sign-in it made', async () => {
    renderPanel({ hasToken: true, tokenSite: A });
    expect(await screen.findByText(/uses a Jira API token/)).toBeInTheDocument();
    await connect();
    approve(grant('ada'));
    await comeBack();
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('Use Person ada for acme.atlassian.net?')).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('acme.atlassian.net was left as it was.')).toBeInTheDocument();
    expect(mutations().map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /api/anywhere/integrations/install', 'DELETE /api/anywhere/integrations/jira/ada',
    ]);
  });

  it('asks before changing the account of a site, and never removes a sign-in that was there before', async () => {
    server = { ...server, installs: [grant('ada'), grant('bo')] };
    bind(A, 'ada');
    renderPanel();
    await connect('Connect another site');
    approve(grant('bo'));
    await comeBack();
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText(/as Person bo instead of the account it uses now/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await screen.findByText('acme.atlassian.net was left as it was.');
    expect(mutations().some((call) => call.method === 'DELETE' || call.path.endsWith('/activate'))).toBe(false);

    await connect('Connect another site');
    approve({ ...grant('bo') });
    server = { ...server, installs: (server.installs ?? []).map((install) => (install.workspaceId === 'bo' ? { ...install, installedAt: 3 } : install)) };
    await comeBack();
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Use this account' }));
    await waitFor(() => expect(mutations().at(-1)?.body).toEqual({ workspaceId: 'bo', expectedPreviousId: 'ada' }));
  });

  it('renews the same account without a question', async () => {
    server = { ...server, installs: [grant('ada', { status: 'reconnect', deletesAt: Date.UTC(2027, 0, 31, 12) })] };
    bind(A, 'ada');
    renderPanel({ hasToken: true });
    const site = await row(A);
    expect(site.getByText('Needs reconnect')).toBeInTheDocument();
    expect(site.getByText('Reconnect by Jan 31, 2027. After that, overdeck.ai deletes this sign-in.')).toBeInTheDocument();
    await userEvent.click(site.getByRole('button', { name: 'Reconnect' }));
    await screen.findByRole('button', { name: 'Check connection' });
    approve(grant('ada'));
    await comeBack();
    expect(await (await row(A)).findByText('Connected')).toBeInTheDocument();
    expect(screen.queryByText(/overdeck\.ai deletes/)).toBeNull();
    expect(mutations().at(-1)?.body).toEqual({ workspaceId: 'ada', expectedPreviousId: 'ada' });
  });

  it('when several changed, uses none until one is chosen', async () => {
    renderPanel();
    await connect();
    approve(grant('ada'), grant('bo', {}, B));
    await comeBack();
    expect(await screen.findByText(/More than one Jira sign-in changed/)).toBeInTheDocument();
    expect(mutations()).toHaveLength(1);
    const choice = screen.getByText('Person bo on beta.atlassian.net').closest('li') as HTMLElement;
    await userEvent.click(within(choice).getByRole('button', { name: 'Use this sign-in' }));
    await waitFor(() => expect(mutations().at(-1)?.body).toEqual({ workspaceId: 'bo', expectedPreviousId: null }));
    await row(B);
  });

  it('a denied approval leaves setup open to try again, and ignores other machines', async () => {
    renderPanel();
    await connect();
    approve(grant('elsewhere', { target: { thisMachine: false, label: 'laptop' } }));
    await comeBack();
    expect(screen.queryByRole('status')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByText(/No new sign-in yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect Jira' })).toBeEnabled();
    expect(mutations()).toHaveLength(1);
  });

  it('says when the link expired, and shows the link when the tab was blocked', async () => {
    vi.mocked(window.open).mockReturnValue(null);
    installAnswer = { status: 200, body: { url: LINK, expiresAt: Date.now() - 1 } };
    renderPanel();
    await connect();
    expect(screen.getByRole('link', { name: 'Continue to Atlassian' })).toHaveAttribute('href', LINK);
    await comeBack();
    expect(await screen.findByText(/link expired/)).toBeInTheDocument();
  });

  it('a refused start closes the tab and shows why', async () => {
    installAnswer = { status: 503, body: { error: 'Integrations are not configured on this directory', code: 'integration_not_configured' } };
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Connect Jira' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Integrations are not configured on this directory'));
    expect(tab.close).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Check connection' })).toBeNull();
  });

  it('disconnects one site, and opens the token form for it only when asked', async () => {
    server = { ...server, installs: [grant('ada'), grant('bo', {}, B)] };
    bind(A, 'ada');
    bind(B, 'bo');
    renderPanel({ hasToken: true });
    await userEvent.click((await row(A)).getByRole('button', { name: 'Disconnect' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }));
    expect(await (await row(A)).findByText('Disconnected')).toBeInTheDocument();
    expect((await row(B)).getByText('Connected')).toBeInTheDocument();
    expect((await row(B)).queryByRole('button', { name: 'Use an API token instead' })).toBeNull();
    expect(tokenForm().open).toBe(false);
    await userEvent.click((await row(A)).getByRole('button', { name: 'Use an API token instead' }));
    expect(tokenForm().open).toBe(true);
    expect(tokenForm().getByLabelText('Jira site')).toHaveValue(A);
    // The sign-in is forgotten by the server, and only once the token works.
    expect(mutations().map((call) => call.method)).toEqual(['DELETE']);
  });

  it('agrees with the banner when Jira refuses a sign-in the directory still calls active', async () => {
    server = { ...server, installs: [grant('ada')] };
    bind(A, 'ada');
    server = { ...server, jiraBindings: { defaultSite: A, sites: [{ site: A, state: 'selected', workspaceId: 'ada', refused: true }] } };
    renderPanel();
    const site = await row(A);
    expect(site.getByText('Needs reconnect')).toBeInTheDocument();
    for (const name of ['Reconnect', 'Use an API token instead', 'Disconnect']) expect(site.getByRole('button', { name })).toBeInTheDocument();
  });

  it('a signed-out machine can still put a site on a token', async () => {
    bind(A, 'ada');
    server = { ...server, directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'x' }, jiraSignIn: 'unknown' };
    renderPanel({ hasToken: true });
    const site = await row(A);
    expect(site.getByText('Signed out')).toBeInTheDocument();
    expect(site.getAllByRole('button').map((button) => button.textContent)).toEqual(['Use an API token instead']);
    await userEvent.click(site.getByRole('button', { name: 'Use an API token instead' }));
    await userEvent.type(tokenForm().getByLabelText('E-mail'), 'ada@example.com');
    await userEvent.click(tokenForm().getByRole('button', { name: 'Check and save' }));
    await waitFor(() => expect(mutations().at(-1)?.body).toEqual({ site: A, email: 'ada@example.com', token: null, expectedPreviousId: 'ada' }));
  });

  it('lists a dead sign-in no site uses, to remove and not to use', async () => {
    server = { ...server, installs: [grant('ada', { status: 'reconnect', deletesAt: Date.UTC(2027, 0, 31, 12) })] };
    renderPanel();
    const dead = within((await screen.findByText(/no longer works, deleted on Jan 31, 2027$/)).closest('li') as HTMLElement);
    expect(dead.getAllByRole('button').map((button) => button.textContent)).toEqual(['Remove']);
    await userEvent.click(dead.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText(/no longer works/)).toBeNull());
    expect(mutations()).toEqual([{ method: 'DELETE', path: '/api/anywhere/integrations/jira/ada', body: undefined }]);
  });

  it('signed out, offers the token first and the sign-in to overdeck.ai beside it', async () => {
    server = { ...server, directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'x' }, jiraSignIn: 'unknown' };
    renderPanel();
    expect(await screen.findByText('Use an API token, or sign in to overdeck.ai to use your Atlassian sign-in.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Jira' })).toBeNull();
  });

  it('asks and lists without a name when Jira does not say who signed in', async () => {
    server = { ...server, installs: [grant('bo', { jiraPerson: undefined, status: 'reconnect' })] };
    renderPanel({ hasToken: true, tokenSite: A });

    const dead = within((await screen.findByText(/no longer works/)).closest('li') as HTMLElement);
    expect(dead.getByText(/^Sign-in from .* on acme\.atlassian\.net/)).toBeInTheDocument();
    expect(dead.queryByText(/Jira user/)).toBeNull();

    await connect();
    approve(grant('ada', { jiraPerson: undefined }));
    await comeBack();
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('Use this sign-in for acme.atlassian.net?')).toBeInTheDocument();
    expect(dialog.getByText(/as the Atlassian account you just approved instead of with your Jira API token/)).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Use this account' }));
    expect(await screen.findByText('acme.atlassian.net is connected.')).toBeInTheDocument();
    const site = await row(A);
    expect(site.queryByText(/Signed in as/)).toBeNull();

    expect(screen.queryByText(/Jira user/)).toBeNull();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });
});

describe('the Jira box offers a step in every state (PAN-8217)', () => {
  const signedOut = () => { server = { ...server, directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'x' }, jiraSignIn: 'unknown' }; };
  const box = () => document.querySelector('[data-settings-place="tracker-keys-connect-jira"]');
  /** The form shows without a press, and no Connect Jira. */
  const onlyForm = () => {
    expect(within(box() as HTMLElement).getByRole('heading', { name: 'Connect Jira' })).toBeInTheDocument();
    expect(tokenForm()).toMatchObject({ open: true, collapsible: false });
    expect(tokenForm().getByRole('button', { name: 'Check and save' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Jira' })).toBeNull();
  };
  const CHECKING = 'Checking whether overdeck.ai offers the Jira sign-in…';
  const NO_ANSWER = 'overdeck.ai did not answer, so the Jira sign-in cannot start now.';

  it('while it loads, and until the first fresh read has an answer', async () => {
    server = { ...server, jiraSignIn: 'unknown' };
    let finish = () => {};
    onFresh = () => new Promise<void>((resolve) => { finish = resolve; });
    renderPanel();
    expect(screen.getByText(CHECKING)).toBeInTheDocument();
    onlyForm();
    await waitFor(() => expect(calls.some((call) => call.path.endsWith('?fresh=1'))).toBe(true));
    expect(screen.getByText(CHECKING)).toBeInTheDocument();
    server = { ...server, jiraSignIn: 'available' };
    await act(async () => finish());
    expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeInTheDocument();
    expect(tokenForm()).toMatchObject({ open: false, collapsible: true });
    await userEvent.click(screen.getByText('Use an API token'));
    expect(tokenForm().open).toBe(true);
  });

  it('and keeps a form open that is in use when the sign-in turns out to be offered', async () => {
    server = { ...server, jiraSignIn: 'unknown' };
    let finish = () => {};
    onFresh = () => new Promise<void>((resolve) => { finish = resolve; });
    renderPanel();
    await userEvent.type(tokenForm().getByLabelText('E-mail'), 'ada');
    server = { ...server, jiraSignIn: 'available' };
    await act(async () => finish());
    await screen.findByRole('button', { name: 'Connect Jira' });
    expect(tokenForm().open).toBe(true);
    expect(tokenForm().getByLabelText('E-mail')).toHaveFocus();
  });

  it('when overdeck.ai does not offer the sign-in', async () => {
    server = { ...server, jiraSignIn: 'unavailable' };
    bind(A, null);
    renderPanel();
    expect(await screen.findByText('overdeck.ai does not offer the Jira sign-in at the moment. Use an API token.')).toBeInTheDocument();
    onlyForm();
    expect((await row(A)).getAllByRole('button').map((button) => button.textContent)).toEqual(['Use an API token instead']);
  });

  it('when overdeck.ai does not answer, with Try again', async () => {
    server = { ...server, jiraSignIn: 'unknown' };
    renderPanel();
    expect(await screen.findByText(NO_ANSWER)).toBeInTheDocument();
    onlyForm();
    const before = calls.filter((call) => call.path.endsWith('?fresh=1')).length;
    expect(before).toBe(1);
    onFresh = () => { server = { ...server, jiraSignIn: 'available' }; };
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeInTheDocument();
  });

  it('when the list cannot be read, with Try again', async () => {
    listStatus = 500;
    renderPanel();
    expect(await screen.findByText('The Jira sign-ins could not be read.')).toBeInTheDocument();
    onlyForm();
    listStatus = 200;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeInTheDocument();
  });

  it('but none on a device that may not manage it, whose tab closes again', async () => {
    listStatus = 403;
    requestJiraSetup({ step: 'sign_in', site: A });
    renderPanel();
    expect(await screen.findByText(/This device cannot manage Jira sign-ins/)).toBeInTheDocument();
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(document.querySelector('form')).toBeNull();
  });

  describe('a request from another place', () => {
    it('sign_in starts the sign-in without a second press', async () => {
      requestJiraSetup({ step: 'sign_in', site: A });
      expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
      renderPanel();
      expect(await screen.findByRole('button', { name: 'Check connection' })).toBeInTheDocument();
      expect(tab.location.href).toBe(LINK);
      expect(window.open).toHaveBeenCalledTimes(1);
      expect(takeJiraSetup()).toBeNull();
      expect(mutations()).toHaveLength(1);
    });

    it('a press on Connect Jira in the line at the top is taken exactly once', async () => {
      const line = (repair: string) => ({ primary: 'linear', configured: [{ type: 'jira', name: 'Jira', hasKey: false, envVar: 'x', isPrimary: false, jiraSites: [{ site: A, address: A, state: 'missing', message: 'x', repair }] }] });
      trackerStatus = line('sign_in');
      render(<QueryClientProvider client={new QueryClient()}><MissingTrackerKeysBanner onOpenSettings={() => renderPanel()} /></QueryClientProvider>);
      const inLine = await screen.findByRole('button', { name: 'Connect Jira' });
      await userEvent.click(inLine);
      expect(await screen.findByRole('button', { name: 'Check connection' })).toBeInTheDocument();
      expect(tab.location.href).toBe(LINK);
      expect(takeJiraSetup()).toBeNull();
      expect(mutations().map((call) => call.path)).toEqual(['/api/anywhere/integrations/install']);
    });

    it('sign_in works while the box is already open, and shows the link when the tab was blocked', async () => {
      renderPanel();
      await screen.findByRole('button', { name: 'Connect Jira' });
      vi.mocked(window.open).mockReturnValue(null);
      act(() => requestJiraSetup({ step: 'sign_in', site: null }));
      const link = await screen.findByRole('link', { name: 'Continue to Atlassian' });
      expect(link).toHaveAttribute('href', LINK);
      await waitFor(() => expect(link).toHaveFocus());
      expect(screen.getByText(/The browser blocked the new tab/)).toBeInTheDocument();
    });

    it('sign_in that is refused closes the tab and shows the form for the site', async () => {
      installAnswer = { status: 503, body: { error: 'not offered', code: 'integration_not_configured' } };
      requestJiraSetup({ step: 'sign_in', site: B });
      renderPanel();
      await waitFor(() => expect(tab.close).toHaveBeenCalled());
      expect(tab.location.href).toBe('about:blank');
      await waitFor(() => expect(tokenForm().getByLabelText('Jira site')).toHaveValue(B));
      expect(tokenForm().open).toBe(true);
      await waitFor(() => expect(tokenForm().getByLabelText('E-mail')).toHaveFocus());
    });

    it('sign_in that is no longer offered sends no start', async () => {
      onFresh = () => { server = { ...server, jiraSignIn: 'unavailable' }; };
      requestJiraSetup({ step: 'sign_in', site: B });
      renderPanel();
      await waitFor(() => expect(tab.close).toHaveBeenCalled());
      expect(mutations()).toEqual([]);
      await waitFor(() => expect(tokenForm().getByLabelText('Jira site')).toHaveValue(B));
    });

    it('sign_in in the desktop app opens the page in the browser', async () => {
      const openExternal = vi.fn(async () => undefined);
      vi.stubGlobal('overdeckBridge', { isDesktopApp: () => true, openExternal });
      requestJiraSetup({ step: 'sign_in', site: A });
      renderPanel();
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith(LINK));
      expect(window.open).not.toHaveBeenCalled();
      expect(screen.queryByRole('link', { name: 'Continue to Atlassian' })).toBeNull();
    });

    it('token opens the form for the site, also when the list cannot be read', async () => {
      for (const status of [200, 500]) {
        listStatus = status;
        requestJiraSetup({ step: 'token', site: B });
        renderPanel();
        await waitFor(() => expect(tokenForm().getByLabelText('Jira site')).toHaveValue(B));
        expect(tokenForm().open).toBe(true);
        await waitFor(() => expect(tokenForm().getByLabelText('E-mail')).toHaveFocus());
        cleanup();
      }
    });

    it('account puts the focus on the sign-in to overdeck.ai', async () => {
      signedOut();
      bind(A, 'ada');
      requestJiraSetup({ step: 'account', site: A });
      renderPanel();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toHaveFocus());
    });
  });

  describe('after a sign-in to overdeck.ai that was started here', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    /** Presses Sign in, then finishes it on the other page; the directory follows one poll later. */
    async function signIn(jiraSignIn: IntegrationsResponse['jiraSignIn']): Promise<void> {
      signedOut();
      renderPanel();
      fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
      fireEvent.change(tokenForm().getByLabelText('Jira site'), { target: { value: B } });
      await screen.findByRole('link', { name: 'Open overdeck.ai sign-in' });
      account = { ...account, signedIn: true, signIn: { state: 'succeeded', authorizeUrl: null, message: null } };
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await screen.findByText(CHECKING)).toBeInTheDocument();
      onFresh = () => { server = { ...server, jiraSignIn }; };
      server = { ...server, directory: { signedIn: true, state: 'online' }, installs: [], installsError: null };
      await vi.advanceTimersByTimeAsync(2_000);
    }

    it('shows and focuses the link to Atlassian when the sign-in is offered', async () => {
      await signIn('available');
      const link = await screen.findByRole('link', { name: 'Continue to Atlassian' });
      expect(link).toHaveAttribute('href', LINK);
      await waitFor(() => expect(link).toHaveFocus());
      expect(window.open).not.toHaveBeenCalled();
      expect(screen.queryByText(/The browser blocked/)).toBeNull();
      expect(tokenForm().getByLabelText('Jira site')).toHaveValue(B);
    });

    it('puts the focus into the form, with what was typed, when it is not', async () => {
      await signIn('unavailable');
      await waitFor(() => expect(tokenForm().getByLabelText('E-mail')).toHaveFocus());
      expect(tokenForm().getByLabelText('Jira site')).toHaveValue(B);
      expect(mutations().map((call) => call.path)).toEqual(['/api/account/sign-in']);
    });

    it('starts nothing for a site that has a sign-in, which works again', async () => {
      bind(A, 'ada');
      await signIn('available');
      await screen.findByRole('button', { name: 'Connect another site' });
      await vi.advanceTimersByTimeAsync(100);
      expect(mutations().map((call) => call.path)).toEqual(['/api/account/sign-in']);
    });

    it.each(['the sign-in failed', 'a token was saved'])('goes on no more once %s', async (reason) => {
      signedOut();
      renderPanel();
      fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
      await screen.findByRole('link', { name: 'Open overdeck.ai sign-in' });
      if (reason === 'the sign-in failed') {
        account = { ...account, signIn: { state: 'failed', authorizeUrl: null, message: 'cancelled' } };
        await vi.advanceTimersByTimeAsync(2_000);
        await screen.findByText('cancelled');
      } else {
        fireEvent.change(tokenForm().getByLabelText('Jira site'), { target: { value: A } });
        fireEvent.click(tokenForm().getByRole('button', { name: 'Check and save' }));
        await screen.findByText(/The token is saved\./);
      }
      const before = mutations().length;
      // Someone signs in elsewhere.
      account = { ...account, signedIn: true, signIn: { state: 'succeeded', authorizeUrl: null, message: null } };
      server = { ...server, directory: { signedIn: true, state: 'online' }, installs: [], installsError: null, jiraSignIn: 'available' };
      window.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(2_000);
      await screen.findByRole('button', { name: 'Connect Jira' });
      await vi.advanceTimersByTimeAsync(100);
      expect(mutations()).toHaveLength(before);
      expect(screen.queryByRole('link', { name: 'Continue to Atlassian' })).toBeNull();
    });

    it('says why it failed', async () => {
      signedOut();
      account = { ...account, signIn: { state: 'failed', authorizeUrl: null, message: 'The sign-in was cancelled.' } };
      renderPanel();
      expect(await screen.findByText('The sign-in was cancelled.')).toBeInTheDocument();
    });
  });
});
