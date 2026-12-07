import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import type { ServerTab, ViewerOutput } from '../host-types.js';
import { BrowserControlBusyError } from '../server-browser.js';
import { SessionControl } from '../session-control.js';
import { claimForAgent, onAgentLeadChanged, onControlTaken, runOnSystemLane } from '../tab-control.js';
import type { BrowserViewer } from '../viewer.js';
import { hostHarness, settle, stopServerBrowser, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-5): one controller per tab — auto-take, take from another viewer, release on
// disconnect, the agent claim seam, and REST mutations ordered behind viewer input.

afterEach(async () => {
  await stopServerBrowser();
});

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return { snapshot, page };
}

interface Attached {
  readonly viewer: BrowserViewer;
  /** Every output so far, accumulated across reads. */
  readonly outputs: () => Promise<ViewerOutput[]>;
  readonly control: () => Promise<Extract<ViewerOutput, { type: 'control' }>>;
  readonly send: (message: Parameters<BrowserViewer['input']>[0]) => Promise<void>;
  readonly close: () => Promise<void>;
}

async function attach(harness: HostHarness, tabId: string, canOperate = true): Promise<Attached> {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const seen: ViewerOutput[] = [];
  const outputs = async () => {
    await settle();
    seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
    return seen;
  };
  return {
    viewer,
    outputs,
    control: async () => (await outputs()).filter((output) => output.type === 'control').at(-1) as Extract<ViewerOutput, { type: 'control' }>,
    send: (message) => Effect.runPromise(viewer.input(message)),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe('tab control (host)', () => {
  it('gives the first viewer of an unclaimed tab control and lets a second one watch', async () => {
    const harness = hostHarness();
    const { snapshot } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    expect(await first.control()).toMatchObject({ controller: 'you', canOperate: true, agent: null, dialog: null });
    const second = await attach(harness, snapshot.tabId);
    expect(await second.control()).toMatchObject({ controller: 'another-viewer', canOperate: true });
    expect(await first.control()).toMatchObject({ controller: 'you' });
  });

  it('lets the watching viewer take control, flipping both views and bumping the generation', async () => {
    const harness = hostHarness();
    const { snapshot } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    const before = (await first.control()).generation;
    await second.send({ type: 'takeControl' });
    const [firstView, secondView] = [await first.control(), await second.control()];
    expect(firstView.controller).toBe('another-viewer');
    expect(secondView.controller).toBe('you');
    expect(secondView.generation).toBeGreaterThan(before);
    expect(firstView.generation).toBe(secondView.generation);
  });

  it('makes the tab unclaimed for the others when the controller disconnects', async () => {
    const harness = hostHarness();
    const { snapshot } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    await first.close();
    expect(await second.control()).toMatchObject({ controller: 'unclaimed' });
    await second.send({ type: 'takeControl' });
    expect(await second.control()).toMatchObject({ controller: 'you' });
  });

  it('releases control on request', async () => {
    const harness = hostHarness();
    const { snapshot } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    await first.send({ type: 'releaseControl' });
    expect(await first.control()).toMatchObject({ controller: 'unclaimed' });
  });

  it('never gives a read-only viewer control', async () => {
    const harness = hostHarness();
    const { snapshot } = await openTab(harness);
    const reader = await attach(harness, snapshot.tabId, false);
    expect(await reader.control()).toMatchObject({ controller: 'unclaimed', canOperate: false });
    await reader.send({ type: 'takeControl' });
    expect(await reader.control()).toMatchObject({ controller: 'unclaimed' });
  });

  it('claims an unclaimed tab for an agent, names it to every viewer, and refuses while a viewer controls', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const { snapshot } = await openTab(harness);
    const first = await attach(harness, snapshot.tabId);
    const second = await attach(harness, snapshot.tabId);
    const refused = await Effect.runPromise(Effect.flip(host.claimForAgent(snapshot.tabId, { agentId: 'agent-1', label: 'PAN-1 work' })));
    expect(refused).toBeInstanceOf(BrowserControlBusyError);
    await first.send({ type: 'releaseControl' });
    const release = await Effect.runPromise(host.claimForAgent(snapshot.tabId, { agentId: 'agent-1', label: 'PAN-1 work' }));
    for (const viewer of [first, second]) {
      expect(await viewer.control()).toMatchObject({ controller: 'agent', agent: { id: 'agent-1', label: 'PAN-1 work' } });
    }
    // A viewer that attaches while the agent controls watches.
    const third = await attach(harness, snapshot.tabId);
    expect(await third.control()).toMatchObject({ controller: 'agent', agent: { id: 'agent-1', label: 'PAN-1 work' } });
    release();
    expect(await first.control()).toMatchObject({ controller: 'unclaimed', agent: null });
  });

  it('lets a viewer take control back from an agent', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const { snapshot } = await openTab(harness);
    await Effect.runPromise(host.claimForAgent(snapshot.tabId, { agentId: 'agent-1', label: 'Agent' }));
    const viewer = await attach(harness, snapshot.tabId);
    expect(await viewer.control()).toMatchObject({ controller: 'agent' });
    await viewer.send({ type: 'takeControl' });
    expect(await viewer.control()).toMatchObject({ controller: 'you' });
  });

  it('calls onControlTaken listeners when a viewer takes a tab with an assigned agent, and only then (PAN-6043 D-17)', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const taken: string[] = [];
    const unsubscribe = onControlTaken((tab) => void taken.push(tab.tabId));
    try {
      const plain = await openTab(harness);
      await attach(harness, plain.snapshot.tabId);
      const watcher = await attach(harness, plain.snapshot.tabId);
      await watcher.send({ type: 'takeControl' });
      expect(await watcher.control()).toMatchObject({ controller: 'you' });
      expect(taken).toEqual([]);

      const claimed = await openTab(harness);
      await Effect.runPromise(host.claimForAgent(claimed.snapshot.tabId, { agentId: 'agent-1', label: 'Agent' }));
      const viewer = await attach(harness, claimed.snapshot.tabId);
      await viewer.send({ type: 'takeControl' });
      expect(await viewer.control()).toMatchObject({ controller: 'you' });
      expect(taken).toEqual([claimed.snapshot.tabId]);
    } finally {
      unsubscribe();
    }
  });

  it('runs REST navigations one at a time on the tab queue', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const { snapshot, page } = await openTab(harness);
    const gate = Promise.withResolvers<void>();
    const gotos: string[] = [];
    page.goto = async (url: string) => {
      gotos.push(url);
      if (url === 'https://slow.test/') await gate.promise;
      return null;
    };
    const slow = Effect.runPromise(host.navigate(snapshot.tabId, 'https://slow.test/'));
    const next = Effect.runPromise(host.navigate(snapshot.tabId, 'https://next.test/'));
    await settle();
    expect(gotos).toEqual(['https://slow.test/']);
    gate.resolve();
    await Promise.all([slow, next]);
    expect(gotos).toEqual(['https://slow.test/', 'https://next.test/']);
  });
});

describe('runOnSystemLane', () => {
  it('runs REST work after viewer input queued before it', async () => {
    const control = new SessionControl(null);
    const tab = { control } as unknown as ServerTab;
    await control.take('viewer');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const events: string[] = [];
    const click = control.human('viewer', async () => {
      started.resolve();
      await finish.promise;
      events.push('viewer click');
    });
    await started.promise;
    const typed = control.human('viewer', async () => {
      events.push('viewer typed');
    });
    const rest = runOnSystemLane(tab, async () => {
      events.push('rest navigate');
      return 'snapshot';
    });
    expect(events).toEqual([]);
    finish.resolve();
    await expect(rest).resolves.toBe('snapshot');
    await Promise.all([click, typed]);
    expect(events).toEqual(['viewer click', 'viewer typed', 'rest navigate']);
  });

  it('fires onAgentLeadChanged when a viewer releases control while an agent is assigned, and when the claim ends (PAN-6046 D-13)', async () => {
    const harness = hostHarness();
    const { snapshot } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    await viewer.outputs();
    const host = await harness.host();
    const tab = await Effect.runPromise(host.withLiveTab(snapshot.tabId, async (live: ServerTab) => live));
    const leads: boolean[] = [];
    const stop = onAgentLeadChanged((changed, lead) => {
      if (changed === tab) leads.push(lead);
    });
    try {
      // An agent claim on an unclaimed tab starts the lead; its release ends it.
      await viewer.send({ type: 'releaseControl' });
      await settle();
      const release = claimForAgent(tab, { agentId: 'agent-1', label: 'Agent' });
      expect(leads).toEqual([true]);
      release();
      expect(leads).toEqual([true, false]);
      // A viewer that releases control while an agent is assigned starts a lead too.
      await viewer.send({ type: 'takeControl' });
      await settle();
      tab.control.setAgent({ id: 'agent-2', label: 'Agent 2' });
      await viewer.send({ type: 'releaseControl' });
      await settle();
      expect(leads).toEqual([true, false, true]);
    } finally {
      stop();
      await viewer.close();
    }
  });

});
