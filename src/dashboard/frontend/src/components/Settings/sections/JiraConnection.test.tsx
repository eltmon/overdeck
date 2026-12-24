/** PAN-6924 WI-6: Connect Jira, against a mocked dashboard that holds the account's sign-ins and this machine's choices. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
      return Response.json({ signedIn: false, githubLogin: null, manageUrl: null, plan: null, tokenRejected: false, relay: null, canSignIn: true, accountError: null, signIn: { state: 'idle', authorizeUrl: null, message: null } });
    }
    if (input.endsWith('/install')) return Response.json(installAnswer.body, { status: installAnswer.status });
    if (input.endsWith('/jira/activate')) {
      const picked = server.installs?.find((install) => install.workspaceId === body?.['workspaceId']);
      bind(picked?.jira?.site ?? '', String(body?.['workspaceId']));
      return Response.json({ jiraBindings: server.jiraBindings });
    }
    if (input.endsWith('/jira/use-token')) {
      server = { ...server, jiraBindings: { defaultSite: null, sites: (server.jiraBindings as JiraBindingsView).sites.filter((entry) => entry.site !== body?.['site']) } };
      return Response.json({ jiraBindings: server.jiraBindings });
    }
    if (method === 'DELETE') {
      const id = input.split('/').at(-1);
      const used = (server.jiraBindings as JiraBindingsView).sites.find((entry) => entry.workspaceId === id);
      server = { ...server, installs: (server.installs ?? []).filter((install) => install.workspaceId !== id) };
      if (used) bind(used.site, null);
      return Response.json({ installs: server.installs });
    }
    return Response.json(server);
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderPanel(props: { hasToken?: boolean; tokenSite?: string | null } = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DialogProvider><JiraConnection hasToken={props.hasToken ?? false} tokenSite={props.tokenSite ?? null} /></DialogProvider>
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
    server = { ...server, installs: [grant('ada', { status: 'reconnect' })] };
    bind(A, 'ada');
    renderPanel({ hasToken: true });
    const site = await row(A);
    expect(site.getByText('Needs reconnect')).toBeInTheDocument();
    await userEvent.click(site.getByRole('button', { name: 'Reconnect' }));
    await screen.findByRole('button', { name: 'Check connection' });
    approve(grant('ada'));
    await comeBack();
    expect(await (await row(A)).findByText('Connected')).toBeInTheDocument();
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

  it('disconnects one site, and puts it back on its token only when asked', async () => {
    server = { ...server, installs: [grant('ada'), grant('bo', {}, B)] };
    bind(A, 'ada');
    bind(B, 'bo');
    renderPanel({ hasToken: true });
    await userEvent.click((await row(A)).getByRole('button', { name: 'Disconnect' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }));
    expect(await (await row(A)).findByText('Disconnected')).toBeInTheDocument();
    expect((await row(B)).getByText('Connected')).toBeInTheDocument();
    expect((await row(B)).queryByRole('button', { name: 'Use an API token instead' })).toBeNull();
    await userEvent.click((await row(A)).getByRole('button', { name: 'Use an API token instead' }));
    await screen.findByText('acme.atlassian.net uses your API token again.');
    expect(mutations().at(-1)).toEqual({ method: 'POST', path: '/api/anywhere/integrations/jira/use-token', body: { site: A, expectedPreviousId: null } });
    expect(document.querySelector(`[data-jira-site="${A}"]`)).toBeNull();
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

  it('a signed-out machine can still put a site back on its token', async () => {
    bind(A, 'ada');
    server = { ...server, directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'x' }, jiraSignIn: 'unknown' };
    renderPanel({ hasToken: true });
    const site = await row(A);
    expect(site.getByText('Signed out')).toBeInTheDocument();
    expect(site.getAllByRole('button').map((button) => button.textContent)).toEqual(['Use an API token instead']);
    await userEvent.click(site.getByRole('button', { name: 'Use an API token instead' }));
    await waitFor(() => expect(mutations().at(-1)?.body).toEqual({ site: A, expectedPreviousId: 'ada' }));
  });

  it('lists a dead sign-in no site uses, to remove and not to use', async () => {
    server = { ...server, installs: [grant('ada', { status: 'reconnect' })] };
    renderPanel();
    const dead = within((await screen.findByText(/no longer works/)).closest('li') as HTMLElement);
    expect(dead.getAllByRole('button').map((button) => button.textContent)).toEqual(['Remove']);
    await userEvent.click(dead.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByText(/no longer works/)).toBeNull());
    expect(mutations()).toEqual([{ method: 'DELETE', path: '/api/anywhere/integrations/jira/ada', body: undefined }]);
  });

  it('signed out, says why an account is needed and offers the sign-in', async () => {
    server = { ...server, directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'x' }, jiraSignIn: 'unknown' };
    renderPanel();
    expect(await screen.findByText(/needs a free overdeck\.ai account/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Jira' })).toBeNull();
  });

  it('shows nothing while the sign-in is not offered and no site uses one', async () => {
    server = { ...server, jiraSignIn: 'unavailable' };
    renderPanel();
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(document.querySelector('[data-component="jira-connection"]')).toBeNull();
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
