import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { AnywhereDialogHost } from '../AnywhereDialogHost';
import { addPeoplePath, useAddPeopleStore, type AddPeopleTarget } from '../addPeopleLink';
import { openAnywhereDialog, useAnywhereDialogStore } from '../anywhereDialogStore';

const toastInfo = vi.fn();
vi.mock('sonner', () => ({ toast: { info: (...args: unknown[]) => toastInfo(...args) } }));

function dialogStub(id: string) {
  return function Stub({ open, onClose, onPair, agentRequestId, peer }: { open: boolean; onClose: () => void; onPair?: () => void; agentRequestId?: string | null; peer?: { label: string } | null }) {
    if (!open) return null;
    return (
      <div data-testid={`dialog-${id}`} data-agent-request-id={agentRequestId ?? ''} data-peer={peer?.label ?? ''}>
        <button type="button" onClick={onClose}>
          close
        </button>
        {onPair && (
          <button type="button" onClick={onPair}>
            pair
          </button>
        )}
      </div>
    );
  };
}

vi.mock('../LinkMachineDialog', () => ({ LinkMachineDialog: dialogStub('link-machine') }));
vi.mock('../AddFlyMachineDialog', () => ({ AddFlyMachineDialog: dialogStub('add-fly-machine') }));
vi.mock('../AddSshMachineDialog', () => ({ AddSshMachineDialog: dialogStub('add-ssh-machine') }));
vi.mock('../SetUpPhoneDialog', () => ({ SetUpPhoneDialog: dialogStub('set-up-phone') }));
vi.mock('../PairDeviceDialog', () => ({ PairDeviceDialog: dialogStub('pair-device') }));
vi.mock('../TailscaleSetupDialog', () => ({ TailscaleSetupDialog: dialogStub('tailscale-setup') }));

let fetchMock: ReturnType<typeof vi.fn>;
let viewerKind = 'root-session';

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) } as Response;
}

function renderHost(opts: { strict?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={client}>
      <AnywhereDialogHost />
    </QueryClientProvider>
  );
  return render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
}

function connectBotDialogs(): Element[] {
  return Array.from(document.querySelectorAll('[data-component="connect-bot-dialog"]'));
}

function allDialogTestIds(): string[] {
  return screen.queryAllByTestId(/^dialog-/).map((el) => el.getAttribute('data-testid')!);
}

beforeEach(() => {
  useAnywhereDialogStore.setState({ dialog: null, agentRequestId: null, platform: null, peer: null });
  viewerKind = 'root-session';
  fetchMock = vi.fn((input: string | URL | Request) => {
    const url = input.toString();
    if (url === '/api/anywhere/status') {
      return Promise.resolve(
        jsonResponse(200, {
          machine: { environmentId: '0f0e0d0c-0000-4000-8000-000000000000', label: 'desk' },
          addresses: [],
          devices: { active: 0 },
          vault: { state: 'off', backend: null },
          problems: [],
          tailscale: { nextStep: 'ready', serveUrl: null, magicDnsName: null },
          viewer: { kind: viewerKind },
        }),
      );
    }
    return Promise.resolve(jsonResponse(404, { error: 'not found' }));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  useAnywhereDialogStore.setState({ dialog: null, agentRequestId: null, platform: null, peer: null });
  toastInfo.mockClear();
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('AnywhereDialogHost', () => {
  it('renders nothing when no dialog is requested', () => {
    renderHost();
    expect(allDialogTestIds()).toEqual([]);
  });

  it.each(['link-machine', 'add-fly-machine', 'add-ssh-machine', 'set-up-phone', 'pair-device'] as const)(
    'opens %s',
    (id) => {
      renderHost();
      act(() => openAnywhereDialog(id));
      expect(allDialogTestIds()).toEqual([`dialog-${id}`]);
    },
  );

  it('close clears the store', () => {
    renderHost();
    act(() => openAnywhereDialog('link-machine'));
    expect(screen.getByTestId('dialog-link-machine')).toBeTruthy();
    screen.getByRole('button', { name: 'close' }).click();
    expect(useAnywhereDialogStore.getState().dialog).toBeNull();
  });

  it('holds the agent request id from the open until close, and a later open without one leaves it null (PAN-4942)', () => {
    openAnywhereDialog('link-machine', { agentRequestId: 'r1' });
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: 'link-machine', agentRequestId: 'r1' });
    useAnywhereDialogStore.getState().close();
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: null, agentRequestId: null });
    openAnywhereDialog('link-machine');
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: 'link-machine', agentRequestId: null });
  });

  it('holds the requested bot platform from the open until close, and a later open without one leaves it null (PAN-5801)', () => {
    openAnywhereDialog('connect-bot', { platform: 'grok-bot' });
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: 'connect-bot', platform: 'grok-bot' });
    useAnywhereDialogStore.getState().close();
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: null, platform: null, peer: null });
    openAnywhereDialog('connect-bot');
    expect(useAnywhereDialogStore.getState()).toMatchObject({ dialog: 'connect-bot', platform: null, peer: null });
  });

  it('hands the agent request id to Link a machine (PAN-4942)', () => {
    renderHost();
    act(() => openAnywhereDialog('link-machine', { agentRequestId: 'r1' }));
    expect(screen.getByTestId('dialog-link-machine')).toHaveAttribute('data-agent-request-id', 'r1');
  });

  it('names a computer until the dialog closes, and none at the next open (PAN-8471)', () => {
    renderHost();
    act(() => openAnywhereDialog('link-machine', { peer: { label: 'laptop', url: 'https://mbp.tailnet.ts.net' } }));
    expect(screen.getByTestId('dialog-link-machine')).toHaveAttribute('data-peer', 'laptop');
    act(() => screen.getByRole('button', { name: 'close' }).click());
    act(() => openAnywhereDialog('link-machine'));
    expect(screen.getByTestId('dialog-link-machine')).toHaveAttribute('data-peer', '');
    act(() => openAnywhereDialog('link-machine', { peer: { label: 'laptop', url: 'https://mbp.tailnet.ts.net' } }));
    act(() => openAnywhereDialog('link-machine', { agentRequestId: 'r1' }));
    expect(screen.getByTestId('dialog-link-machine')).toHaveAttribute('data-peer', '');
  });

  it('opens Tailscale setup for a root session', async () => {
    viewerKind = 'root-session';
    renderHost();
    act(() => openAnywhereDialog('tailscale-setup'));
    await waitFor(() => expect(screen.getByTestId('dialog-tailscale-setup')).toBeTruthy());
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'pair' }));
    expect(allDialogTestIds()).toEqual(['dialog-pair-device']);
  });

  it('refuses Tailscale setup for a paired device', async () => {
    viewerKind = 'device';
    renderHost();
    act(() => openAnywhereDialog('tailscale-setup'));
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith('Tailscale can be set up only from a browser on this machine.'));
    expect(screen.queryByTestId('dialog-tailscale-setup')).toBeNull();
    expect(useAnywhereDialogStore.getState().dialog).toBeNull();
  });

  it("opens connect-bot as the real ConnectBotDialog (not a stub)", () => {
    renderHost();
    act(() => openAnywhereDialog('connect-bot'));
    expect(document.querySelector('[data-component="connect-bot-dialog"]')).toBeTruthy();
  });

  describe('the /settings?connect-bot=<platform> link (PAN-5801)', () => {
    it('opens Connect a bot with Grok Bot selected and removes the parameter', () => {
      window.history.replaceState(null, '', '/settings?connect-bot=grok-bot');
      renderHost();
      expect(connectBotDialogs()).toHaveLength(1);
      expect(screen.getByLabelText('Grok Bot')).toBeChecked();
      expect(window.location.pathname).toBe('/settings');
      expect(window.location.search).toBe('');
    });

    it.each([
      ['chatgpt', 'ChatGPT'],
      ['claude', 'Claude'],
      ['other-mcp', 'Other MCP app'],
    ])('opens Connect a bot on %s (PAN-5954) and removes the parameter', (id, label) => {
      window.history.replaceState(null, '', `/settings?connect-bot=${id}`);
      renderHost();
      expect(connectBotDialogs()).toHaveLength(1);
      expect(screen.getByLabelText(label)).toBeChecked();
      expect(window.location.search).toBe('');
    });

    it('opens Connect a bot with Hermes selected for an unknown id and removes the parameter', () => {
      window.history.replaceState(null, '', '/settings?connect-bot=nope');
      renderHost();
      expect(connectBotDialogs()).toHaveLength(1);
      expect(screen.getByLabelText('Hermes')).toBeChecked();
      expect(window.location.search).toBe('');
    });

    it('keeps other parameters and the hash when it removes the parameter', () => {
      window.history.replaceState(null, '', '/settings?connect-bot=grok-bot&x=1#top');
      renderHost();
      expect(connectBotDialogs()).toHaveLength(1);
      expect(window.location.search).toBe('?x=1');
      expect(window.location.hash).toBe('#top');
    });

    it('ignores the parameter on any path other than /settings', () => {
      window.history.replaceState(null, '', '/activity?connect-bot=grok-bot');
      renderHost();
      expect(connectBotDialogs()).toHaveLength(0);
      expect(window.location.search).toBe('?connect-bot=grok-bot');
    });

    it('opens one dialog under StrictMode, and a close stays closed', () => {
      window.history.replaceState(null, '', '/settings?connect-bot=hermes');
      renderHost({ strict: true });
      expect(connectBotDialogs()).toHaveLength(1);
      act(() => useAnywhereDialogStore.getState().close());
      expect(connectBotDialogs()).toHaveLength(0);
      expect(useAnywhereDialogStore.getState().dialog).toBeNull();
    });
  });

  describe('the add-people address (PAN-7895)', () => {
    const TARGET: AddPeopleTarget = { provider: 'google-chat', workspaceId: '1001', place: 'AAAA' };
    beforeEach(() => useAddPeopleStore.setState({ target: null }));

    it('puts the target into the store, clears its parameters and keeps the hash', () => {
      window.history.replaceState(null, '', addPeoplePath(TARGET));
      renderHost();
      expect(useAddPeopleStore.getState().target).toEqual(TARGET);
      expect(window.location.pathname).toBe('/settings');
      expect(window.location.search).toBe('');
      expect(window.location.hash).toBe('#anywhere-integrations');
      expect(allDialogTestIds()).toEqual([]);
    });

    it('is read once under StrictMode: a close stays closed', () => {
      window.history.replaceState(null, '', addPeoplePath(TARGET));
      renderHost({ strict: true });
      expect(useAddPeopleStore.getState().target).toEqual(TARGET);
      act(() => useAddPeopleStore.getState().close());
      expect(useAddPeopleStore.getState().target).toBeNull();
    });

    it('sets nothing for a malformed address', () => {
      window.history.replaceState(null, '', '/settings?add-people=slack&install=T1&place=nope');
      renderHost();
      expect(useAddPeopleStore.getState().target).toBeNull();
    });
  });
});
