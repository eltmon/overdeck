// @vitest-environment happy-dom
/** PAN-7943: the phone's launch, run through the real shell with a machine that answers when a test says so. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  identity: vi.fn(async () => ({ clientId: '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9', pushPublicKeyHex: 'ee'.repeat(32) })),
  launchUrl: undefined as string | undefined,
  resume: [] as Array<(state: { isActive: boolean }) => void>,
  directoryState: 'online' as string,
  /** Settles the open dials, in order. */
  dials: [] as Array<{ resolve: () => void; reject: (e: Error) => void }>,
  crash: false,
}));

vi.mock('@capacitor/app', () => ({
  App: {
    getLaunchUrl: vi.fn(async () => (harness.launchUrl ? { url: harness.launchUrl } : undefined)),
    addListener: vi.fn(async (event: string, listener: (event: never) => void) => {
      if (event === 'appStateChange') harness.resume.push(listener);
      return { remove: vi.fn() };
    }),
  },
}));
vi.mock('../../native/keys', async () => {
  const { OverdeckKeysWeb } = await import('../../native/keys-web');
  return { OverdeckKeys: new OverdeckKeysWeb(), loadIdentity: harness.identity };
});
vi.mock('../platform', () => ({ shellPlatform: () => 'android' }));
vi.mock('../../native/appearance', () => ({ OverdeckAppearance: { set: vi.fn(async () => undefined) } }));
vi.mock('../directory', () => {
  const client = {
    get state() {
      return harness.directoryState;
    },
    machines: [],
    refusal: null,
    onStateChange: () => () => undefined,
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    send: vi.fn(() => true),
  };
  return {
    createDirectory: () => ({ client, dialer: { close: vi.fn(), onRecovered: () => () => {} }, relayStopped: () => false }),
    useDirectoryState: () => client.state,
    useDirectoryMachines: () => client.machines,
  };
});
vi.mock('../connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connection')>()),
  createConnection: () => ({
    openLink: () => new Promise((resolve, reject) => harness.dials.push({ resolve: () => resolve({}), reject })),
    openPairing: vi.fn(),
    dialRaw: vi.fn(),
    forgetRoutes: vi.fn(),
  }),
}));
vi.mock('../MachineView', async () => {
  const { useEffect } = await import('react');
  const { currentMachine } = await import('../session');
  return {
    MachineView: ({ onCrash }: { onCrash?: () => void }) => {
      useEffect(() => {
        if (harness.crash) onCrash?.();
        else void currentMachine()?.dial().catch(() => undefined);
      }, [onCrash]);
      return <button type="button">usable screen</button>;
    },
  };
});

import { ConnectionError, connectionText } from '../connection';
import { LAUNCH_ORBIT_MS, launchArtHtml } from '../launchArt';
import { LAUNCH_PLAYED_KEY, LAUNCH_STAGE_AFTER_MS, PhoneLaunch } from '../PhoneLaunch';
import ShellApp from '../ShellApp';
import { CURRENT_MACHINE_KEY, removeAccount, useShellStore, writeAccount, writeMachines } from '../store';
import { useConnectionState } from '../../../../../src/dashboard/frontend/src/lib/connectionState';

const ENVIRONMENT = '0b5c6c1e-3f2a-4d8e-9a7b-1c2d3e4f5a6b';
const picture = () => document.querySelector('[data-component="native-launch-art"]');
const launch = () => document.querySelector('[data-component="phone-launch"]');
const usable = () => screen.getByText('usable screen');
const covered = () => usable().closest('[inert]') !== null;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** Renders the shell and lets the promises of the start settle; no time passes. */
async function start(navigate: (path: string) => void = () => undefined) {
  const view = render(<ShellApp navigate={navigate} />);
  expect(launch()).not.toBeNull();
  for (let i = 0; i < 5; i += 1) await advance(0);
  return view;
}

beforeEach(async () => {
  harness.launchUrl = undefined;
  harness.directoryState = 'online';
  harness.crash = false;
  harness.dials.length = 0;
  harness.resume.length = 0;
  sessionStorage.clear();
  localStorage.clear();
  useShellStore.setState({ account: null, machines: [] });
  await writeAccount({ token: 'odd_x', deviceId: 'd', label: 'Pixel' });
  await writeMachines([{
    environmentId: ENVIRONMENT, label: 'desk', machineKeyHex: 'ab'.repeat(32), linkPublicKeyHex: 'cd'.repeat(32),
    linkSecretKeyHex: 'ef'.repeat(32), token: 'odt_x', tokenId: 'tok-1', pairedAt: '2026-11-03T00:00:00.000Z',
  }]);
  localStorage.setItem(CURRENT_MACHINE_KEY, ENVIRONMENT);
  history.replaceState(null, '', '/m');
  useConnectionState.setState({ serverReachable: true, streamLive: false, hasSnapshot: false, restarting: false, sessionAuthFailed: false, reconnect: null });
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  history.replaceState(null, '', '/');
});

describe('the first usable screen', () => {
  it.each([0, 150, 3000])('is there without a further frame when the machine answers after %i ms', async (ms) => {
    await start();
    await advance(ms);
    expect(picture()).not.toBeNull();
    expect(covered()).toBe(true);
    // Only the answer: no timer runs and no frame passes from here.
    await act(async () => harness.dials[0]!.resolve());
    expect(launch()).toBeNull();
    expect(covered()).toBe(false);
  });

  it('comes at once with the data of the last visit, before the machine answers', async () => {
    await start();
    act(() => useConnectionState.setState({ hasSnapshot: true }));
    expect(launch()).toBeNull();
    expect(covered()).toBe(false);
  });

  it('is the sign-in screen when nobody is signed in', async () => {
    await removeAccount();
    await start();
    expect(launch()).toBeNull();
    expect(screen.getByRole('button', { name: /sign in/i })).toBeTruthy();
  });

  it('is the machine list when no machine is open', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    await start();
    expect(launch()).toBeNull();
    expect(screen.getByText('Machines')).toBeTruthy();
  });

  it('is the target of a link, and no other screen before it', async () => {
    localStorage.removeItem(CURRENT_MACHINE_KEY);
    history.replaceState(null, '', '/');
    harness.launchUrl = `ai.overdeck.app:/open#v=1&e=${ENVIRONMENT}&p=%2Fm%3Fsubject%3Dpan-1&t=1`;
    const navigate = vi.fn();
    await start(navigate);
    expect(navigate.mock.calls).toEqual([['/m?subject=pan-1']]);
    // The page reloads now; the machine list never showed.
    expect(launch()).not.toBeNull();
  });

  it('lets a crashed screen show its own Reload', async () => {
    harness.crash = true;
    await start();
    expect(launch()).toBeNull();
  });
});

describe('the picture', () => {
  it('turns once per start of the app, and not after the reload that opens a machine', async () => {
    const first = await start();
    expect(picture()!.hasAttribute('data-orbit')).toBe(true);
    expect(sessionStorage.getItem(LAUNCH_PLAYED_KEY)).toBe('1');
    first.unmount();
    await start();
    expect(picture()!.hasAttribute('data-orbit')).toBe(false);
  });

  it('turns for at most 550 ms, and only where motion is not reduced', () => {
    expect(LAUNCH_ORBIT_MS).toBeLessThanOrEqual(550);
    const { style } = launchArtHtml();
    expect(style.match(/animation:/g)).toHaveLength(1);
    expect(style).toMatch(/@media \(prefers-reduced-motion:no-preference\)\{[^}]*animation:launch-orbit 550ms [^}]* 1\}/);
  });

  it('does not come back when the app returns from the background', async () => {
    await start();
    await act(async () => harness.dials[0]!.resolve());
    act(() => useConnectionState.setState({ streamLive: false, serverReachable: false }));
    await act(async () => {
      for (const listener of harness.resume) listener({ isActive: true });
    });
    await advance(5000);
    expect(launch()).toBeNull();
  });
});

describe('a slow start', () => {
  it('says what it waits for after one second, with the machine list one tap away', async () => {
    harness.directoryState = 'connecting';
    await start();
    await advance(LAUNCH_STAGE_AFTER_MS - 1);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.queryByRole('button', { name: 'Machines' })).toBeNull();
    await advance(1);
    expect(screen.getByRole('status').textContent).toBe('Connecting to overdeck.ai…');
    fireEvent.click(screen.getByRole('button', { name: 'Machines' }));
    expect(launch()).toBeNull();
    expect(localStorage.getItem(CURRENT_MACHINE_KEY)).toBeNull();
    expect(location.pathname).toBe('/');
  });

  it('names the machine once overdeck.ai is connected', async () => {
    await start();
    await advance(LAUNCH_STAGE_AFTER_MS);
    expect(screen.getByRole('status').textContent).toBe('Connecting to desk…');
  });
});

describe('a failed start', () => {
  const fail = () => act(async () => harness.dials.at(-1)!.reject(new ConnectionError('no-path', connectionText.noPath('desk'))));

  it('shows the reason with Retry and Machines, and no picture that waits', async () => {
    const reconnect = vi.fn();
    act(() => useConnectionState.setState({ reconnect }));
    await start();
    await fail();
    expect(launch()!.getAttribute('data-state')).toBe('failed');
    expect(screen.getByRole('alert').textContent).toBe(connectionText.noPath('desk'));
    expect(picture()).toBeNull();
    expect(screen.getByRole('button', { name: 'Machines' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const busy = screen.getByRole('button', { name: 'Trying again…' });
    fireEvent.click(busy);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it('opens the screen when a later try works', async () => {
    const { currentMachine } = await import('../session');
    act(() => useConnectionState.setState({ reconnect: () => void currentMachine()?.dial().catch(() => undefined) }));
    await start();
    await fail();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await fail();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => harness.dials.at(-1)!.resolve());
    expect(launch()).toBeNull();
    expect(covered()).toBe(false);
  });

  it('starts the app again when the keys could not be read', async () => {
    harness.identity.mockRejectedValueOnce(new Error('keychain locked'));
    await start();
    expect(screen.getByRole('alert').textContent).toBe('Overdeck could not start: keychain locked');
    expect(screen.queryByRole('button', { name: 'Machines' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    for (let i = 0; i < 5; i += 1) await advance(0);
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => harness.dials[0]!.resolve());
    expect(launch()).toBeNull();
  });

  it('gives each action a target of 48 px', () => {
    render(<PhoneLaunch stage="" failure="No" retrying={false} onRetry={() => undefined} onMachines={() => undefined} />);
    for (const button of screen.getAllByRole('button')) expect(button.className).toContain('min-h-[48px]');
  });
});
