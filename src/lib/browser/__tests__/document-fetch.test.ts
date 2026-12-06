import type { BrowserStreamInput, BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Exit, Queue, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import type { ViewerOutput } from '../host-types.js';
import { FakeRequest, hostHarness, settle, stopServerBrowser, type FakeCdp, type FakePage, type HostHarness } from './browser-host-fakes.js';

// PAN-6038 (WI-9): HTTP auth through Fetch on the tab's CDP session — every paused document
// request is continued, a challenge becomes an auth dialog for the controller, a second one is
// cancelled, and a new main-frame navigation abandons a pending one.

afterEach(async () => {
  await stopServerBrowser();
});

async function openTab(harness: HostHarness): Promise<{ snapshot: BrowserTabSnapshot; page: FakePage; cdp: FakeCdp }> {
  const host = await harness.host();
  const snapshot = await Effect.runPromise(host.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: 'https://a.test/' }));
  const page = harness.context.pagesOpened.at(-1)!;
  page.load('https://a.test/', 'A');
  await settle();
  return { snapshot, page, cdp: harness.context.cdps.get(page)! };
}

async function attach(harness: HostHarness, tabId: string) {
  const host = await harness.host();
  const scope = await Effect.runPromise(Scope.make());
  const viewer = await Effect.runPromise(
    host.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 70 }).pipe(Scope.provide(scope)),
  );
  const seen: ViewerOutput[] = [];
  return {
    send: (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message)),
    dialog: async () => {
      await settle();
      seen.push(...(await Effect.runPromise(Queue.clear(viewer.output))));
      return seen.filter((output): output is Extract<ViewerOutput, { type: 'control' }> => output.type === 'control').at(-1)?.dialog ?? null;
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const challenge = (cdp: FakeCdp, requestId: string, realm = 'staging') =>
  cdp.emit('Fetch.authRequired', { requestId, authChallenge: { source: 'Server', origin: 'https://a.test', scheme: 'basic', realm } });
const authAnswers = (cdp: FakeCdp) =>
  cdp.sent.filter((entry) => entry.method === 'Fetch.continueWithAuth').map((entry) => entry.params);

describe('document fetch and HTTP auth', () => {
  it('enables Fetch for document requests with auth handling and continues every paused request', async () => {
    const harness = hostHarness();
    const { cdp } = await openTab(harness);
    expect(cdp.sent).toContainEqual({
      method: 'Fetch.enable',
      params: { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }], handleAuthRequests: true },
    });
    cdp.emit('Fetch.requestPaused', { requestId: 'r1', request: { url: 'https://a.test/' } });
    cdp.emit('Fetch.requestPaused', { requestId: 'r2', request: { url: 'https://a.test/next' } });
    await settle();
    expect(cdp.sent.filter((entry) => entry.method === 'Fetch.continueRequest').map((entry) => entry.params)).toEqual([
      { requestId: 'r1' },
      { requestId: 'r2' },
    ]);
  });

  it('shows a challenge as an auth dialog and passes the controller credentials to Chromium only', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    challenge(cdp, 'r1');
    const dialog = await viewer.dialog();
    expect(dialog).toMatchObject({
      type: 'auth',
      message: 'https://a.test asks you to sign in. It says: staging',
      defaultValue: '',
      origin: 'https://a.test',
    });
    await viewer.send({ type: 'dialog', accept: true, authChallengeId: 'stale-id', username: 'ada', password: 'hunter2' });
    expect(authAnswers(cdp)).toEqual([]);
    await viewer.send({ type: 'dialog', accept: true, authChallengeId: dialog!.authChallengeId, username: 'ada', password: 'hunter2' });
    expect(authAnswers(cdp)).toEqual([
      { requestId: 'r1', authChallengeResponse: { response: 'ProvideCredentials', username: 'ada', password: 'hunter2' } },
    ]);
    expect(await viewer.dialog()).toBeNull();
  });

  it('cancels a second challenge while a dialog is pending', async () => {
    const harness = hostHarness();
    const { snapshot, cdp } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    challenge(cdp, 'r1');
    challenge(cdp, 'r2', 'other');
    await settle();
    expect(authAnswers(cdp)).toEqual([{ requestId: 'r2', authChallengeResponse: { response: 'CancelAuth' } }]);
    expect(await viewer.dialog()).toMatchObject({ message: 'https://a.test asks you to sign in. It says: staging' });
  });

  it('dismisses a pending sign-in when a new main-frame navigation starts', async () => {
    const harness = hostHarness();
    const { snapshot, page, cdp } = await openTab(harness);
    const viewer = await attach(harness, snapshot.tabId);
    challenge(cdp, 'r1');
    expect(await viewer.dialog()).toMatchObject({ type: 'auth' });
    page.emit('request', new FakeRequest('https://b.test/', page.mainFrameRef));
    await settle();
    expect(authAnswers(cdp)).toEqual([{ requestId: 'r1', authChallengeResponse: { response: 'CancelAuth' } }]);
    expect(await viewer.dialog()).toBeNull();
  });

  it('ends a REST navigation wait when a sign-in prompt shows', async () => {
    const harness = hostHarness();
    const host = await harness.host();
    const { snapshot, page, cdp } = await openTab(harness);
    page.goto = async (url: string) => {
      page.gotos.push(url);
      // The page stays held by the challenge: goto never settles on its own.
      challenge(cdp, 'r1');
      return new Promise<null>(() => {});
    };
    const navigated = await Effect.runPromise(host.navigate(snapshot.tabId, 'https://a.test/private'));
    expect(navigated.tabId).toBe(snapshot.tabId);
    expect(page.gotos.at(-1)).toBe('https://a.test/private');
  });
});
