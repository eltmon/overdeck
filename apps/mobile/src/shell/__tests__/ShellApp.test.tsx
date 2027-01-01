import { buildPhonePairLink } from '@overdeck/contracts';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const IDENTITY = vi.hoisted(() => ({ clientId: '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9', pushPublicKeyHex: 'ee'.repeat(32) }));
const harness = vi.hoisted(() => ({
  dialKind: 'removed' as 'removed' | 'no-path',
  launchUrl: undefined as string | undefined,
  urlListeners: [] as Array<(event: { url: string }) => void>,
  resumeListeners: [] as Array<(state: { isActive: boolean }) => void>,
  platform: 'android' as 'ios' | 'android',
  sent: [] as Array<{ type: string }>,
  liveActivity: {
    status: vi.fn(async () => ({ supported: true, enabled: true })),
    start: vi.fn(async () => ({ started: true })),
    end: vi.fn(async () => undefined),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  },
  appearance: {
    set: vi.fn(async () => undefined),
  },
  browser: {
    open: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  },
}));

vi.mock('@capacitor/browser', () => ({ Browser: harness.browser }));
vi.mock('@capacitor/app', () => ({
  App: {
    getLaunchUrl: vi.fn(async () => (harness.launchUrl ? { url: harness.launchUrl } : undefined)),
    addListener: vi.fn(async (event: string, listener: (event: never) => void) => {
      if (event === 'appStateChange') harness.resumeListeners.push(listener);
      else harness.urlListeners.push(listener);
      return { remove: vi.fn() };
    }),
  },
}));
vi.mock('../../native/keys', async () => {
  const { OverdeckKeysWeb } = await import('../../native/keys-web');
  return { OverdeckKeys: new OverdeckKeysWeb(), loadIdentity: async () => IDENTITY };
});
vi.mock('../platform', () => ({ shellPlatform: () => harness.platform }));
vi.mock('../../native/liveActivity', () => ({ OverdeckLiveActivity: harness.liveActivity }));
vi.mock('../../native/appearance', () => ({ OverdeckAppearance: harness.appearance }));
vi.mock('../directory', () => ({
  createDirectory: () => ({
    client: {
      state: 'online',
      machines: [],
      refusal: null,
      onStateChange: () => () => undefined,
      start: vi.fn(async () => undefined),
      stop: vi.fn(),
      send: vi.fn((frame: { type: string }) => {
        harness.sent.push(frame);
        return true;
      }),
    },
    dialer: { close: vi.fn(), onRecovered: () => () => {} },
    relayStopped: () => false,
  }),
  useDirectoryState: (client: { state: string }) => client.state,
  useDirectoryMachines: (client: { machines: unknown[] }) => client.machines,
}));
vi.mock('../connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connection')>();
  return {
    ...actual,
    createConnection: () => ({
      openLink: async () => {
        throw harness.dialKind === 'removed'
          ? new actual.ConnectionError('removed', actual.connectionText.removed('desk'))
          : new actual.ConnectionError('no-path', actual.connectionText.noPath('desk'));
      },
      openPairing: vi.fn(),
      dialRaw: vi.fn(),
      forgetRoutes: vi.fn(),
    }),
  };
});
// The machine view dials as the shims would when MobileApp opens its RPC socket.
vi.mock('../MachineView', async () => {
  const { useEffect } = await import('react');
  const { currentMachine } = await import('../session');
  return {
    MachineView: ({ notice, onSettings }: { notice?: import('react').ReactNode; onSettings(): void }) => {
      useEffect(() => {
        void currentMachine()?.dial().catch(() => undefined);
      }, []);
      return (
        <>
          {notice}
          <p>machine view</p>
          <button type="button" onClick={onSettings}>Open settings</button>
        </>
      );
    },
  };
});

import { ACCOUNT_BASE_URL } from '../config';
import { choosePhoneTheme, phoneTheme, reloadPhoneTheme, setMatchComputer } from '../phoneTheme';
import ShellApp from '../ShellApp';
import { CURRENT_MACHINE_KEY, readAccount, readMachines, removeAccount, useShellStore, writeAccount, writeMachines } from '../store';
import type { PairedMachine } from '../types';
import { useConnectionState } from '../../../../../src/dashboard/frontend/src/lib/connectionState';

const PAIR_LINK = buildPhonePairLink({
  environmentId: '0b5c6c1e-3f2a-4d8e-9a7b-1c2d3e4f5a6b',
  machineKeyHex: 'ab'.repeat(32),
  code: 'odp_' + 'cd34'.repeat(16),
});

const MACHINE: PairedMachine = {
  environmentId: '0b5c6c1e-3f2a-4d8e-9a7b-1c2d3e4f5a6b',
  label: 'desk',
  machineKeyHex: 'ab'.repeat(32),
  linkPublicKeyHex: 'cd'.repeat(32),
  linkSecretKeyHex: 'ef'.repeat(32),
  token: 'opt_phone',
  tokenId: 'tok-1',
  pairedAt: '2026-11-03T00:00:00.000Z',
};

beforeEach(async () => {
  harness.dialKind = 'removed';
  harness.launchUrl = undefined;
  harness.urlListeners.length = 0;
  harness.resumeListeners.length = 0;
  harness.platform = 'android';
  harness.sent.length = 0;
  for (const fn of Object.values(harness.liveActivity)) fn.mockClear();
  for (const fn of Object.values(harness.appearance)) fn.mockClear();
  for (const fn of Object.values(harness.browser)) fn.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  reloadPhoneTheme();
  useShellStore.setState({ account: null, machines: [] });
  await writeAccount({ token: 'odd_x', deviceId: 'd', label: 'Pixel' });
  await writeMachines([MACHINE]);
  localStorage.setItem(CURRENT_MACHINE_KEY, MACHINE.environmentId);
  history.replaceState(null, '', '/m');
  // PAN-6644: the store defaults to streamLive false (phase 'delayed'), which
  // matches the pre-existing dial-failure tests' expectation of a visible banner.
  useConnectionState.setState({ serverReachable: true, streamLive: false, hasSnapshot: false, restarting: false, sessionAuthFailed: false });
});

afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

describe('ShellApp launch picture (PAN-7943)', () => {
  const picture = (container: HTMLElement) => container.querySelectorAll('[data-component="native-launch-art"]');

  it('is there from the first render, once, and leaves with the first screen', async () => {
    const { container } = render(<ShellApp navigate={() => undefined} />);
    expect(picture(container)).toHaveLength(1);
    expect(container.querySelector('[data-component="logo-sting"]')).toBeNull();
    await screen.findByText('This phone was removed from desk. Pair again.');
    expect(picture(container)).toHaveLength(0);
  });

  it('leaves for the sign-in screen, which waits for no machine', async () => {
    await removeAccount();
    const { container } = render(<ShellApp navigate={() => undefined} />);
    expect(picture(container)).toHaveLength(1);
    await screen.findByRole('button', { name: /sign in/i });
    expect(picture(container)).toHaveLength(0);
  });
});

describe('ShellApp machine view', () => {
  it('shows the removed screen when the link dial is refused as unknown-peer', async () => {
    render(<ShellApp navigate={() => undefined} />);
    expect(await screen.findByText('This phone was removed from desk. Pair again.')).toBeTruthy();
    expect(screen.getByText('Pair again')).toBeTruthy();
  });

  it('Forget deletes the machine record and returns to the list', async () => {
    render(<ShellApp navigate={() => undefined} />);
    const forget = await screen.findByText('Forget');
    await act(async () => forget.click());
    expect(await readMachines()).toHaveLength(1);
    const confirm = screen.getByRole('button', { name: 'Forget this machine' });
    await act(async () => confirm.click());
    expect(await screen.findByText('Machines')).toBeTruthy();
    expect(await readMachines()).toEqual([]);
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBeNull();
  });

  it('shows any other dial failure as an in-flow banner over the machine view while disconnected (PAN-6644 AC1)', async () => {
    harness.dialKind = 'no-path';
    act(() => { useConnectionState.setState({ hasSnapshot: true }); });
    render(<ShellApp navigate={() => undefined} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('No direct path to desk. Install Tailscale on it and on this phone.Messages you sent may still arrive. They update when the connection is back.');
    expect(alert.className).not.toContain('fixed');
    expect(screen.getByText('machine view')).toBeTruthy();
  });

  it('shows no banner for the same dial failure once the connection is live (PAN-6644 AC2)', async () => {
    harness.dialKind = 'no-path';
    act(() => { useConnectionState.setState({ serverReachable: true, streamLive: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false }); });
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('machine view');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('opens the pair screen when a pair link arrives during the machine view', async () => {
    harness.dialKind = 'no-path';
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('machine view');
    await act(async () => {
      for (const listener of harness.urlListeners) listener({ url: PAIR_LINK });
    });
    expect(((await screen.findByPlaceholderText('ai.overdeck.app:/pair#…')) as HTMLInputElement).value).toBe(PAIR_LINK);
    expect(screen.queryByText('machine view')).toBeNull();
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBeNull();
  });

  it('handles a launch URL once per app process, not again after a reload', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    harness.launchUrl = PAIR_LINK;
    const first = render(<ShellApp navigate={() => undefined} />);
    expect(await screen.findByPlaceholderText('ai.overdeck.app:/pair#…')).toBeTruthy();
    first.unmount();
    render(<ShellApp navigate={() => undefined} />);
    expect(await screen.findByText('Machines')).toBeTruthy();
    expect(screen.queryByPlaceholderText('ai.overdeck.app:/pair#…')).toBeNull();
  });

  it('does not reopen a pair link that arrived while running after a reload (iOS reports it as the launch URL)', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    const first = render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('Machines');
    await act(async () => {
      for (const listener of harness.urlListeners) listener({ url: PAIR_LINK });
    });
    expect(await screen.findByPlaceholderText('ai.overdeck.app:/pair#…')).toBeTruthy();
    first.unmount();
    // Pairing reloads the page; iOS then answers getLaunchUrl() with the link that opened the app.
    harness.urlListeners.length = 0;
    harness.launchUrl = PAIR_LINK;
    render(<ShellApp navigate={() => undefined} />);
    expect(await screen.findByText('Machines')).toBeTruthy();
    expect(screen.queryByPlaceholderText('ai.overdeck.app:/pair#…')).toBeNull();
  });
});

describe('ShellApp cold start (PAN-7945)', () => {
  const start = async () => {
    const view = render(<ShellApp navigate={() => undefined} />);
    await act(async () => {});
    return view;
  };
  const address = () => location.pathname + location.search;

  beforeEach(() => {
    harness.dialKind = 'no-path';
    history.replaceState(null, '', '/');
  });

  it('opens Home of the machine that was open last', async () => {
    await start();
    expect(await screen.findByText('machine view')).toBeTruthy();
    expect(address()).toBe('/m?tab=home');
  });

  it('opens the machine list when no machine was open, or when the open one is not paired any more', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    const first = await start();
    expect(await screen.findByText('Machines')).toBeTruthy();
    first.unmount();
    sessionStorage.clear();
    localStorage.setItem(CURRENT_MACHINE_KEY, 'forgotten');
    await start();
    expect(await screen.findByText('Machines')).toBeTruthy();
    expect(address()).toBe('/');
  });

  it('keeps the machine list when a running app returns to it', async () => {
    const cold = await start();
    cold.unmount();
    history.replaceState(null, '', '/');
    await start();
    expect(await screen.findByText('Machines')).toBeTruthy();
    expect(address()).toBe('/');
  });

  it('keeps a page the app was reloaded on', async () => {
    history.replaceState(null, '', '/m?conversation=c-1');
    await start();
    expect(await screen.findByText('machine view')).toBeTruthy();
    expect(address()).toBe('/m?conversation=c-1');
  });

  it('opens the target of a link that starts the app, not Home', async () => {
    harness.launchUrl = `ai.overdeck.app:/open#v=1&e=${MACHINE.environmentId}&p=%2Fm%3Fsubject%3Ds-1&t=1`;
    const navigate = vi.fn();
    render(<ShellApp navigate={navigate} />);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/m?subject=s-1'));
    expect(address()).toBe('/');
  });
});

describe('ShellApp Match computer (PAN-7975)', () => {
  const setLive = (streamLive: boolean) => act(async () => { useConnectionState.setState({ streamLive }); });
  const asked = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/phones/self/appearance').length;
  let answer: () => Response;

  beforeEach(() => {
    harness.dialKind = 'no-path';
    answer = () => new Response(JSON.stringify({ theme: 'blueprint' }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/phones/self/appearance' ? answer() : new Response('{}'))));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks nothing while it is off', async () => {
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('machine view');
    await setLive(true);
    expect(asked()).toBe(0);
    expect(document.documentElement.dataset.theme).toBe('broadsheet');
  });

  it('asks once for each live connection, never while there is none, and Settings keeps the answer after the machine is left', async () => {
    choosePhoneTheme('iris');
    setMatchComputer(true);
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('machine view');
    expect(asked()).toBe(0);
    await setLive(true);
    expect(asked()).toBe(1);
    expect(document.documentElement.dataset.theme).toBe('blueprint');

    // The app comes back: the transport resets and the connection is made again.
    await setLive(false);
    answer = () => new Response('', { status: 503 });
    await setLive(true);
    expect(asked()).toBe(2);
    expect(document.documentElement.dataset.theme).toBe('blueprint');

    await setLive(false);
    await act(async () => screen.getByRole('button', { name: 'Open settings' }).click());
    expect(screen.getByText('desk did not answer. Using Blueprint, the last theme it shared.')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Match computer' }).getAttribute('aria-checked')).toBe('true');
    expect(asked()).toBe(2);
  });

  it('says in Settings that an older computer cannot share its theme', async () => {
    choosePhoneTheme('iris');
    setMatchComputer(true);
    answer = () => new Response(JSON.stringify({ missingScope: 'admin' }), { status: 403 });
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('machine view');
    await setLive(true);
    await act(async () => screen.getByRole('button', { name: 'Open settings' }).click());
    expect(screen.getByText('desk has an older Overdeck that cannot share its theme. Using Iris from this phone.')).toBeTruthy();
  });

  it('turned on in Settings it connects to nothing; forgetting the machine drops its theme', async () => {
    choosePhoneTheme('iris');
    setMatchComputer(true);
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('machine view');
    await setLive(true);
    await act(async () => screen.getByRole('button', { name: 'Open settings' }).click());
    expect(screen.getByText('Using Blueprint from desk. Choose a theme below to stop matching.')).toBeTruthy();
    const toggle = screen.getByRole('switch', { name: 'Match computer' });
    await act(async () => toggle.click());
    expect(document.documentElement.dataset.theme).toBe('iris');
    await act(async () => toggle.click());
    expect(document.documentElement.dataset.theme).toBe('blueprint');
    expect(asked()).toBe(1);

    await act(async () => screen.getByRole('button', { name: 'Forget desk' }).click());
    await act(async () => screen.getByRole('button', { name: 'Forget this machine' }).click());
    expect(await screen.findByText('Using Iris from this phone. Open a computer to match it.')).toBeTruthy();
    expect(document.documentElement.dataset.theme).toBe('iris');
    expect(phoneTheme().machine).toBeNull();
  });

  it('a computer that removed this phone leaves no theme behind', async () => {
    choosePhoneTheme('iris');
    setMatchComputer(true);
    localStorage.setItem('overdeck.phoneTheme.machine', `d/${MACHINE.environmentId}`);
    localStorage.setItem('overdeck.phoneTheme.matched', JSON.stringify({ [`d/${MACHINE.environmentId}`]: 'kiln' }));
    reloadPhoneTheme();
    expect(document.documentElement.dataset.theme).toBe('kiln');
    harness.dialKind = 'removed';
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('This phone was removed from desk. Pair again.');
    expect(document.documentElement.dataset.theme).toBe('iris');
  });
});

describe('ShellApp Live Activity (PAN-4839 WI-10)', () => {
  beforeEach(() => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
  });

  it('starts the card on iOS, and the Settings switch ends it and unregisters', async () => {
    harness.platform = 'ios';
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    const toggle = await screen.findByRole('switch', { name: 'Live Activity' });
    expect(harness.liveActivity.start).toHaveBeenCalledTimes(1);
    await act(async () => toggle.click());
    expect(harness.liveActivity.end).toHaveBeenCalledTimes(1);
    expect(harness.sent).toContainEqual({ type: 'activity-unregister' });
    expect(localStorage.getItem('overdeck.liveActivity')).toBe('off');
    expect(screen.getByRole('switch', { name: 'Live Activity' }).getAttribute('aria-checked')).toBe('false');
  });

  it('reads the iOS permission again on resume, so the Settings row follows iOS Settings', async () => {
    harness.platform = 'ios';
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    expect(await screen.findByRole('switch', { name: 'Live Activity' })).toBeTruthy();
    harness.liveActivity.status.mockResolvedValueOnce({ supported: true, enabled: false });
    await act(async () => {
      for (const listener of harness.resumeListeners) listener({ isActive: true });
    });
    expect(await screen.findByText('Turn on Live Activities for Overdeck in iOS Settings.')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Live Activity' })).toBeNull();
    expect(harness.liveActivity.start).toHaveBeenCalledTimes(2);
  });

  it('shows no Live Activity row and never calls the plugin on Android', async () => {
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    await screen.findByText('Paired machines');
    expect(screen.queryByText('Live Activity')).toBeNull();
    expect(harness.liveActivity.status).not.toHaveBeenCalled();
    expect(harness.liveActivity.start).not.toHaveBeenCalled();
  });
});

describe('ShellApp notification taps', () => {
  const OTHER = 'e91ffda1-431a-483d-a6e4-a72079516ea4';
  const openLink = (environmentId: string, t: string) =>
    `ai.overdeck.app:/open#v=1&e=${environmentId}&p=%2Fm%3Fsubject%3Dpan-4840-conv&t=${t}`;
  const tap = async (url: string) =>
    act(async () => {
      for (const listener of harness.urlListeners) listener({ url });
    });

  beforeEach(() => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
  });

  it('opens the paired machine at the notification path, once per link', async () => {
    const navigate = vi.fn();
    render(<ShellApp navigate={navigate} />);
    await screen.findByText('Machines');
    await tap(openLink(MACHINE.environmentId, '1'));
    expect(navigate).toHaveBeenCalledWith('/m?subject=pan-4840-conv');
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBe(MACHINE.environmentId);
    await tap(openLink(MACHINE.environmentId, '1'));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('opens the step of a bot on the computer that sent the notification, and not on the one that was open (PAN-8200)', async () => {
    await writeMachines([MACHINE, { ...MACHINE, environmentId: OTHER, label: 'attic', tokenId: 'tok-2' }]);
    localStorage.setItem(CURRENT_MACHINE_KEY, MACHINE.environmentId);
    const navigate = vi.fn();
    render(<ShellApp navigate={navigate} />);
    await screen.findByText('machine view');
    await tap(`ai.overdeck.app:/open#v=1&e=${OTHER}&p=${encodeURIComponent('/m/bots?view=approvals&step=mbe_1')}&t=7`);
    expect(navigate).toHaveBeenCalledWith('/m/bots?view=approvals&step=mbe_1');
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBe(OTHER);
  });

  it('keeps what was written to the bots of a paired computer, and forgets it with the computer (PAN-8200)', async () => {
    const key = (id: string) => `overdeck.bots.drafts:${id}`;
    localStorage.setItem(key(MACHINE.environmentId), '{"chats":{}}');
    localStorage.setItem(key(OTHER), '{"chats":{}}');
    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('Machines');
    expect(localStorage.getItem(key(MACHINE.environmentId))).not.toBeNull();
    expect(localStorage.getItem(key(OTHER))).toBeNull();
    await act(async () => { await writeMachines([]); useShellStore.setState({ machines: [] }); });
    expect(localStorage.getItem(key(MACHINE.environmentId))).toBeNull();
  });

  it('shows the machine list for a machine this phone is not paired with', async () => {
    const navigate = vi.fn();
    render(<ShellApp navigate={navigate} />);
    await screen.findByText('Machines');
    await tap(openLink(OTHER, '2'));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText('Machines')).toBeTruthy();
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBeNull();
  });

  it('opens the paired machine from a cold launch', async () => {
    const navigate = vi.fn();
    harness.launchUrl = openLink(MACHINE.environmentId, '3');
    render(<ShellApp navigate={navigate} />);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/m?subject=pan-4840-conv'));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('does not replay the cold-launch link over a later warm tap after the reload', async () => {
    const link = (subject: string, t: string) =>
      `ai.overdeck.app:/open#v=1&e=${MACHINE.environmentId}&p=%2Fm%3Fsubject%3D${subject}&t=${t}`;
    const navigate = vi.fn();
    // Android keeps answering getLaunchUrl() with the cold-launch link for the whole process.
    harness.launchUrl = link('a', '5');
    const cold = render(<ShellApp navigate={navigate} />);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/m?subject=a'));
    cold.unmount(); // The navigate reload.

    harness.urlListeners.length = 0;
    const afterCold = render(<ShellApp navigate={navigate} />);
    await screen.findByText('Machines');
    await tap(link('b', '6'));
    expect(navigate).toHaveBeenLastCalledWith('/m?subject=b');
    afterCold.unmount(); // The warm tap's reload.

    render(<ShellApp navigate={navigate} />);
    await screen.findByText('Machines');
    // Let boot finish handling getLaunchUrl() before asserting nothing more navigated.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(navigate.mock.calls).toEqual([['/m?subject=a'], ['/m?subject=b']]);
  });

  it('still skips the cold-launch link after more than 20 warm taps', async () => {
    const link = (subject: string, t: string) =>
      `ai.overdeck.app:/open#v=1&e=${MACHINE.environmentId}&p=%2Fm%3Fsubject%3D${subject}&t=${t}`;
    const navigate = vi.fn();
    harness.launchUrl = link('cold', '0');
    const cold = render(<ShellApp navigate={navigate} />);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/m?subject=cold'));
    cold.unmount();

    harness.urlListeners.length = 0;
    const warm = render(<ShellApp navigate={navigate} />);
    await screen.findByText('Machines');
    for (let i = 1; i <= 21; i++) await tap(link(`w${i}`, String(i)));
    expect(navigate).toHaveBeenLastCalledWith('/m?subject=w21');
    warm.unmount();

    render(<ShellApp navigate={navigate} />);
    await screen.findByText('Machines');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(navigate).toHaveBeenLastCalledWith('/m?subject=w21');
    expect(navigate).toHaveBeenCalledTimes(22);
  });

  it('does nothing while signed out', async () => {
    await removeAccount();
    const navigate = vi.fn();
    render(<ShellApp navigate={navigate} />);
    await screen.findByText('Sign in');
    await tap(openLink(MACHINE.environmentId, '4'));
    expect(navigate).not.toHaveBeenCalled();
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBeNull();
  });
});

describe('ShellApp appearance (PAN-5041 WI-5)', () => {
  beforeEach(() => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true;
  });

  afterEach(() => {
    delete (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__;
    vi.unstubAllGlobals();
  });

  it('applies the native plugin on boot, and tapping Light updates the theme and the plugin with no server sync', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(<ShellApp navigate={() => undefined} />);
    await screen.findByText('Machines');
    expect(harness.appearance.set).toHaveBeenCalledWith({ appearance: 'system' });

    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());

    const light = await screen.findByRole('radio', { name: /^Light/ });
    await act(async () => light.click());

    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('overdeck.appearance')).toBe('light');
    expect(harness.appearance.set).toHaveBeenCalledWith({ appearance: 'light' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ShellApp account deletion notice (PAN-5107)', () => {
  it('renders the Delete account button when opening Settings from the machine list', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    expect(await screen.findByRole('button', { name: 'Delete account' })).toBeTruthy();
  });

  it('Settings → Delete account opens the account page with Browser.open', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    const deleteButton = await screen.findByRole('button', { name: 'Delete account' });
    await act(async () => deleteButton.click());
    expect(harness.browser.open).toHaveBeenCalledTimes(1);
    expect(harness.browser.open).toHaveBeenCalledWith({ url: `${ACCOUNT_BASE_URL}/account` });
  });

  it('Settings → Delete account keeps the phone signed in and Settings open', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    const deleteButton = await screen.findByRole('button', { name: 'Delete account' });
    await act(async () => deleteButton.click());
    expect(await readAccount()).not.toBeNull();
    expect(await screen.findByRole('button', { name: 'Delete account' })).toBeTruthy();
  });

  it('Settings → Delete account keeps the paired machines and sends no forget-client frame', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    render(<ShellApp navigate={() => undefined} />);
    const settings = await screen.findByText('Settings');
    await act(async () => settings.click());
    const deleteButton = await screen.findByRole('button', { name: 'Delete account' });
    await act(async () => deleteButton.click());
    expect(await readMachines()).toContainEqual(MACHINE);
    expect(harness.sent.some((frame) => frame.type === 'forget-client')).toBe(false);
  });
});
