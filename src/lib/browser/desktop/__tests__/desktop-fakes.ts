/**
 * PAN-6050 test fakes: a desktop channel whose guests attach on `createTab` (or never), and the
 * guests' pages as Playwright sees them over the relay.
 */
import type { DesktopBrowserCommand, DesktopBrowserDetachReason, DesktopBrowserEvent } from '@overdeck/contracts';
import { Effect, PubSub, Stream } from 'effect';
import { vi } from 'vitest';

import { FakeContext } from '../../__tests__/browser-host-fakes.js';
import type { DesktopBrowserChannelShape, DesktopTabDetached } from '../desktop-channel.js';

export function fakeDesktop(options: { autoAttach?: boolean; hostReady?: boolean } = {}) {
  const commands: DesktopBrowserCommand[] = [];
  const attached = new Set<string>();
  const state = { connected: true, hostReady: options.hostReady ?? true, autoAttach: options.autoAttach ?? true, touchId: false };
  const attachWaiters = new Map<string, Array<(attached: boolean) => void>>();
  const readyWaiters: Array<(ready: boolean) => void> = [];
  const detached = Effect.runSync(PubSub.unbounded<DesktopTabDetached>());
  const events = Effect.runSync(PubSub.unbounded<DesktopBrowserEvent>());
  const attach = (tabId: string) => {
    attached.add(tabId);
    for (const resolve of attachWaiters.get(tabId) ?? []) resolve(true);
    attachWaiters.delete(tabId);
  };
  const channel: DesktopBrowserChannelShape = {
    available: true,
    isConnected: () => state.connected,
    hasTouchIdPasskeys: () => state.connected && state.touchId,
    isHostReady: () => state.hostReady,
    awaitHostReady: (ms) =>
      Effect.promise(
        () =>
          new Promise<boolean>((resolve) => {
            if (state.hostReady) return resolve(true);
            readyWaiters.push(resolve);
            setTimeout(() => resolve(false), ms);
          }),
      ),
    awaitAttached: (tabId, ms) =>
      Effect.promise(
        () =>
          new Promise<boolean>((resolve) => {
            if (attached.has(tabId)) return resolve(true);
            attachWaiters.set(tabId, [...(attachWaiters.get(tabId) ?? []), resolve]);
            setTimeout(() => resolve(false), ms);
          }),
      ),
    isAttached: (tabId) => attached.has(tabId),
    attached: Stream.empty,
    detached: Stream.fromPubSub(detached),
    isShown: () => true,
    loadFailure: () => undefined,
    endpoint: (tabId) => Effect.succeed(`ws://127.0.0.1:1/${tabId}`),
    send: (command) =>
      Effect.sync(() => {
        commands.push(command);
        if (command.type === 'createTab' && state.autoAttach) attach(command.tabId);
        if (command.type === 'closeTab') attached.delete(command.tabId);
      }),
    request: () => Effect.succeed([]),
    events: Stream.fromPubSub(events),
  };
  return {
    channel,
    commands,
    state,
    detach: (tabId: string, reason: DesktopBrowserDetachReason) => {
      attached.delete(tabId);
      Effect.runSync(PubSub.publish(detached, { tabId, reason }));
    },
    /** Publishes a desktop event (humanInput, audible, ...) to the host. */
    emit: (event: DesktopBrowserEvent) => void Effect.runSync(PubSub.publish(events, event)),
    setHostReady: (ready: boolean) => {
      state.hostReady = ready;
      if (ready) for (const resolve of readyWaiters.splice(0)) resolve(true);
    },
  };
}

/** The desktop guests' pages, as Playwright sees them over the relay. */
export function desktopPages() {
  const context = new FakeContext();
  const browserCloses: Array<() => void> = [];
  return {
    context,
    browserCloses,
    connect: vi.fn(async () => {
      const page = await context.newPage();
      return {
        browser: {
          close: vi.fn(async () => {
            for (const listener of browserCloses.splice(0)) listener();
          }),
        },
        page,
      };
    }),
  };
}
