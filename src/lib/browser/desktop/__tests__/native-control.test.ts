import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { hostHarness, settle, stopServerBrowser } from '../../__tests__/browser-host-fakes.js';
import { desktopPages, fakeDesktop } from './desktop-fakes.js';

// PAN-6050 WI-10 (D-9): human input and agent control on a native tab.

afterEach(async () => {
  await stopServerBrowser();
});

async function nativeTab() {
  const desktop = fakeDesktop();
  const pages = desktopPages();
  const h = hostHarness({ deps: { desktopChannel: desktop.channel, connectDesktopPage: pages.connect as never } });
  const host = await h.host();
  const tab = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' } }));
  await settle();
  expect(tab.render).toBe('desktop');
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId: tab.tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70, frames: false }).pipe(Scope.provide(scope)),
  );
  await settle();
  /** The newest control output the desktop viewer received. */
  const control = async () => {
    await settle();
    const outputs = await Effect.runPromise(Queue.clear(viewer.output));
    return outputs.filter((output) => output.type === 'control').at(-1);
  };
  const locks = () => desktop.commands.filter((command) => command.type === 'controlLock');
  return { desktop, host, tabId: tab.tabId, viewer, control, locks, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

describe('native tab control (D-9)', () => {
  it('gives an unclaimed native tab to the desktop viewer on a person\'s input (ac3)', async () => {
    const t = await nativeTab();
    await Effect.runPromise(t.viewer.input({ type: 'releaseControl' }));
    expect(await t.control()).toMatchObject({ controller: 'unclaimed' });
    t.desktop.emit({ type: 'humanInput', tabId: t.tabId });
    expect(await t.control()).toMatchObject({ controller: 'you' });
    await t.close();
  });

  it('keeps the agent in control and locks the guest while it holds the tab (ac2), and unlocks on release (ac4)', async () => {
    const t = await nativeTab();
    await Effect.runPromise(t.viewer.input({ type: 'releaseControl' }));
    await settle();
    const release = await Effect.runPromise(t.host.claimForAgent(t.tabId, { agentId: 'agent-pan-1', label: 'PAN-1 · work' }));
    await settle();
    expect(t.locks().at(-1)).toEqual({ type: 'controlLock', tabId: t.tabId, agentHolds: true });
    t.desktop.emit({ type: 'humanInput', tabId: t.tabId });
    expect(await t.control()).toMatchObject({ controller: 'agent' });
    release();
    await settle();
    expect(t.locks().at(-1)).toEqual({ type: 'controlLock', tabId: t.tabId, agentHolds: false });
    await t.close();
  });
});
