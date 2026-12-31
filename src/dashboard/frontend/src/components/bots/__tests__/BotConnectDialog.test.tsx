import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

const openSettingsSection = vi.fn();
vi.mock('../../../lib/settingsSection', () => ({ openSettingsSection: (id: string) => openSettingsSection(id) }));

import type { AccountView } from '../../Settings/anywhere/accountApi';
import type { BotPlatform } from '../../Settings/anywhere/botSnippets';
import { BotConnectDialog } from '../BotConnectDialog';
import type { MachineFacts } from '../botModel';
import { _resetBotsFlowStoreForTests, useBotsFlowStore, type BotDialogKind } from '../botsFlowStore';

const MANAGE_URL = 'https://account.overdeck.ai/account';

function facts(overrides: Partial<MachineFacts> = {}): MachineFacts {
  return { signedIn: true, canSignIn: true, manageUrl: MANAGE_URL, relayAddon: 'yes', publicMcp: null, relay: null, ...overrides };
}

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    signedIn: false,
    githubLogin: null,
    manageUrl: null,
    plan: null,
    tokenRejected: false,
    relay: null,
    canSignIn: true,
    accountError: null,
    signIn: { state: 'idle', authorizeUrl: null, message: null },
    ...overrides,
  };
}

function open(platform: BotPlatform, kind: BotDialogKind, machine: MachineFacts = facts(), view: AccountView | null = account()) {
  const turnOnAndConnect = vi.fn(async () => {});
  useBotsFlowStore.setState({ dialog: { platform, kind }, turnOnAndConnect });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <BotConnectDialog facts={machine} account={view} />
    </QueryClientProvider>,
  );
  return { ...result, turnOnAndConnect };
}

beforeEach(() => {
  _resetBotsFlowStoreForTests();
  openSettingsSection.mockReset();
});

afterEach(() => {
  _resetBotsFlowStoreForTests();
});

describe('BotConnectDialog', () => {
  it('renders nothing without a dialog', () => {
    const { container } = render(<BotConnectDialog facts={facts()} account={null} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('consent: lists what turns on, and Enter runs turnOnAndConnect for the bot', async () => {
    const machine = facts();
    const { turnOnAndConnect } = open('chatgpt', 'consent', machine);
    expect(screen.getByRole('dialog', { name: 'Connect ChatGPT' })).toBeInTheDocument();
    expect(screen.getByText('Turn on Public MCP')).toBeInTheDocument();
    expect(screen.getByText('Get this machine an address through overdeck.ai')).toBeInTheDocument();
    // PAN-6240: only the machine's own address is the unreadable one.
    expect(screen.getByText("At this machine's own address the relay passes encrypted traffic and cannot read it.")).toBeInTheDocument();
    expect(screen.getByText(/You can turn both off at any time/)).toHaveTextContent('on the Bots page or in Settings → Anywhere.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Turn on and connect' })).toHaveFocus());

    await userEvent.keyboard('{Enter}');
    expect(turnOnAndConnect).toHaveBeenCalledWith('chatgpt', machine);
  });

  it('consent: names the smaller way, to publish one bot, and goes there without turning anything on (PAN-8206)', async () => {
    const { turnOnAndConnect } = open('chatgpt', 'consent');
    await userEvent.click(screen.getByRole('button', { name: 'publish that bot' }));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/agents?view=capabilities#served-agents');
    expect(useBotsFlowStore.getState().dialog).toBeNull();
    expect(turnOnAndConnect).not.toHaveBeenCalled();
    window.history.replaceState(null, '', '/');
  });

  it('consent: marks a step that is already on', () => {
    open('grok-bot', 'consent', facts({ publicMcp: { enabled: true, funnelCommands: [], funnelOffCommands: [], mcpUrl: null } }));
    expect(screen.getByText('Turn on Public MCP').textContent).toBe('Turn on Public MCP (already on)');
    expect(screen.getByText('Get this machine an address through overdeck.ai').textContent).toBe('Get this machine an address through overdeck.ai');
  });

  it('consent: Cancel closes the dialog without turning anything on', async () => {
    const { turnOnAndConnect } = open('chatgpt', 'consent');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useBotsFlowStore.getState().dialog).toBeNull();
    expect(turnOnAndConnect).not.toHaveBeenCalled();
  });

  it('consent: waits for the machine facts before it turns anything on', async () => {
    const turnOnAndConnect = vi.fn(async () => {});
    useBotsFlowStore.setState({ dialog: { platform: 'chatgpt', kind: 'consent' }, turnOnAndConnect });
    render(<BotConnectDialog facts={facts()} account={null} ready={false} />);
    expect(screen.getByRole('button', { name: 'Turn on and connect' })).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    expect(turnOnAndConnect).not.toHaveBeenCalled();
  });

  it('sign-in: leads with the reason and renders the account sign-in', () => {
    open('chatgpt', 'sign-in', facts({ signedIn: false }));
    expect(screen.getByRole('dialog', { name: 'Sign in to connect ChatGPT' })).toBeInTheDocument();
    const body = screen.getByTestId('bot-connect-sign-in');
    expect(body.textContent?.startsWith('This machine is not signed in to overdeck.ai.')).toBe(true);
    expect(body).toHaveTextContent('The public address that ChatGPT needs comes from your overdeck.ai account.');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('sign-in: a shell bot gets the shell reason, and a signed-in machine closes the dialog', () => {
    const { rerender } = open('hermes', 'sign-in', facts({ signedIn: false }));
    expect(screen.getByTestId('bot-connect-sign-in')).toHaveTextContent('Hermes reaches this machine through your overdeck.ai account.');
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <BotConnectDialog facts={facts({ signedIn: true })} account={account({ signedIn: true })} />
      </QueryClientProvider>,
    );
    expect(useBotsFlowStore.getState().dialog).toBeNull();
  });

  it('get-address: offers no Tailscale Funnel for claude', () => {
    open('claude', 'get-address', facts({ relayAddon: 'no' }));
    expect(screen.getByRole('dialog', { name: 'Claude needs a public address' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use Tailscale Funnel' })).toBeNull();
    expect(screen.getByTestId('bot-connect-get-address')).not.toHaveTextContent('Tailscale');
  });

  it('get-address: Tailscale Funnel opens Settings → Anywhere for grok-bot', async () => {
    open('grok-bot', 'get-address', facts({ relayAddon: 'no' }));
    expect(screen.getByTestId('bot-connect-get-address')).toHaveTextContent('If you use Tailscale, Tailscale Funnel does the same.');
    await userEvent.click(screen.getByRole('button', { name: 'Use Tailscale Funnel' }));
    expect(openSettingsSection).toHaveBeenCalledWith('anywhere');
    expect(useBotsFlowStore.getState().dialog).toBeNull();
  });

  it('get-address: See the add-on links the account page, and is absent without one', () => {
    const { unmount } = open('chatgpt', 'get-address', facts({ relayAddon: 'no' }));
    const link = screen.getByRole('link', { name: 'See the add-on' });
    expect(link).toHaveAttribute('href', `${MANAGE_URL}#plans`);
    expect(link).toHaveAttribute('target', '_blank');
    unmount();
    open('chatgpt', 'get-address', facts({ relayAddon: 'no', manageUrl: null }));
    expect(screen.queryByRole('link', { name: 'See the add-on' })).toBeNull();
  });

  it('names no price in any dialog', () => {
    const cases: Array<[BotPlatform, BotDialogKind]> = [
      ['chatgpt', 'consent'],
      ['chatgpt', 'sign-in'],
      ['hermes', 'sign-in'],
      ['claude', 'get-address'],
      ['grok-bot', 'get-address'],
    ];
    for (const [platform, kind] of cases) {
      const { unmount } = open(platform, kind, facts({ signedIn: kind !== 'sign-in', relayAddon: 'no' }));
      expect(screen.getByRole('dialog').textContent).not.toContain('$');
      unmount();
    }
  });
});
