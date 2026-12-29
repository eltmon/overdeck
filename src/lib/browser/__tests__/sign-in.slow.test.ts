/**
 * An agent's sign-in request against real Chromium (PAN-7797, PRD WI-6). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/sign-in.slow.test.ts
 *
 * The real host, the real watch and the real routes; a person viewer drives the tab through stream input.
 * The site is tests/fixtures/browser/pan-7797-sign-in-site.mjs. Credentials are made up and built at
 * runtime, and no other site is asked for anything.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserStreamInput } from '@overdeck/contracts';
import { Effect, Exit, Layer, Scope } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { messageAgent, emitActivityEntry } = vi.hoisted(() => ({
  messageAgent: vi.fn(async (..._args: unknown[]) => ({ delivered: true })),
  emitActivityEntry: vi.fn(),
}));
vi.mock('../../agents/messaging.js', () => ({ messageAgent }));
vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry,
}));

import { startPan7797SignInSite } from '../../../../tests/fixtures/browser/pan-7797-sign-in-site.mjs';
import { OTHER_AGENT, resetSignInAuth, signInCalls } from '../../../dashboard/server/routes/__tests__/sign-in-harness.js';
import { DEFAULT_NORMALIZED_BROWSER } from '../../config-yaml/browser.js';
import { getOverdeckDatabase } from '../../overdeck/infra.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { SIGN_IN_LOOK_MS, SIGN_IN_QUIET_MS, SIGN_IN_TELL_AFTER_MS } from '../sign-in/watch.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';

const FIRST_FIELD = 60;
const SECOND_FIELD = 120;
const BUTTON = 180;
/** Long enough for the watch to have ended the request, had it taken the page for a finished sign-in. */
const LONG_LOOK_MS = SIGN_IN_QUIET_MS + 3 * SIGN_IN_LOOK_MS;
const PASSWORD = ['made', 'up', randomBytes(6).toString('hex')].join('-');
const CODE = ['7797', randomBytes(6).toString('hex')].join('-');

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a sign-in for an agent in real Chromium (PAN-7797, WI-6)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;
  let site: Awaited<ReturnType<typeof startPan7797SignInSite>>;
  let service: ServerBrowser['Service'];
  let call: ReturnType<typeof signInCalls>['call'];
  const logged: string[] = [];
  const answers: unknown[] = [];

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'pan-7797-sign-in-slow-'));
    process.env.OVERDECK_HOME = home;
    site = await startPan7797SignInSite();
    const deps = defaultServerBrowserDeps({
      readConfig: () => ({ ...DEFAULT_NORMALIZED_BROWSER, sandbox: true }),
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts(options),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      navigationPolicy: async () => ({ trustedOrigins: [], ports: [], blockedHosts: [], privateNetwork: 'loopback' }),
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
    service = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps)).pipe(Layer.provide(tabManagerLayer)))),
    );
    call = signInCalls(async () => service).call;
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((arg) => (arg instanceof Error ? `${arg.stack}` : JSON.stringify(arg))).join(' ')));
    }
  }, 60_000);

  beforeEach(() => resetSignInAuth());

  afterAll(async () => {
    vi.restoreAllMocks();
    await stopServerBrowser();
    await site.close();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  const asAgent = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const answer = await call(OTHER_AGENT, method, path, body);
    answers.push(answer);
    return answer;
  };
  const urlOf = async (tabId: string) => {
    const { navStatus } = await Effect.runPromise(service.getTab(tabId));
    return navStatus._tag === 'Success' ? navStatus.url : null;
  };
  const shows = (tabId: string, path: string) =>
    vi.waitFor(async () => expect(await urlOf(tabId)).toBe(`${site.base}${path}`), { timeout: 20_000, interval: 50 });
  /** What the agent hears within `ms`. A result it has read is not sent to it as a message. */
  const result = async (requestId: string, ms = 20_000) =>
    (await asAgent('GET', `/api/browser/agent/sign-in/${requestId}/wait?timeoutMs=${ms}`)).body.status;

  /** A person in front of the tab: with no claim on it, the first viewer gets control. */
  async function person(tabId: string) {
    const scope = await Effect.runPromise(Scope.make());
    const viewer = await Effect.runPromise(
      service.attachViewer({ tabId, canOperate: true, maxWidth: 1280, maxHeight: 800, quality: 50, person: true }).pipe(Scope.provide(scope)),
    );
    const send = (message: BrowserStreamInput) => Effect.runPromise(viewer.input(message));
    const click = async (y: number) => {
      await send({ type: 'mouse', action: 'down', x: 200, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 });
      await send({ type: 'mouse', action: 'up', x: 200, y, button: 'left', buttons: 0, clickCount: 1, modifiers: 0 });
    };
    return {
      click,
      fill: async (y: number, text: string) => {
        await click(y);
        await send({ type: 'text', text });
      },
      leave: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  }

  async function ask(way: 'mail' | 'pages' | 'window', name: string) {
    const { tabId } = await Effect.runPromise(service.openTab({ owner: { kind: 'issue', issueId: 'PAN-1' }, url: `${site.base}/login?way=${way}` }));
    await shows(tabId, `/login?way=${way}`);
    const asked = await asAgent('POST', '/api/browser/agent/sign-in', { tabId, site: name, reason: `To use ${name}`, browser: 'overdeck', why: 'The test drives this tab.' });
    expect(asked).toMatchObject({ status: 201, body: { status: 'pending' } });
    return { tabId, requestId: asked.body.requestId as string };
  }

  it('ends a sign-in with a code by mail after the code, and what was typed reaches no sink', async () => {
    const { tabId, requestId } = await ask('mail', 'Mail site');
    const operator = await person(tabId);
    await operator.fill(FIRST_FIELD, 'ada');
    await operator.fill(SECOND_FIELD, PASSWORD);
    await operator.click(BUTTON);
    await shows(tabId, '/code');
    expect(await asAgent('POST', '/api/browser/agent/screenshot', { tabId })).toMatchObject({ status: 409, body: { error: 'browser_sign_in_pending' } });
    expect((await asAgent('GET', `/api/browser/agent/status?tabId=${tabId}`)).body).toMatchObject({ url: site.base, title: null });
    // The person looks for the mail: the page stays as it is, and so does the request.
    expect(await result(requestId, LONG_LOOK_MS)).toBe('pending');

    await operator.fill(FIRST_FIELD, CODE);
    await operator.click(BUTTON);
    await shows(tabId, '/apps');
    // The message goes out only when nobody waits; this one is not read in time.
    await vi.waitFor(() => expect(messageAgent).toHaveBeenCalledOnce(), { timeout: LONG_LOOK_MS + SIGN_IN_TELL_AFTER_MS + 5_000, interval: 200 });
    expect(messageAgent.mock.calls[0]![1]).toBe(`The page left the sign-in to Mail site. Take a snapshot of tab ${tabId} to check, then go on.`);
    expect(await result(requestId)).toBe('signed-in');

    // The agent is back on the tab and reads everything it can.
    expect((await asAgent('GET', `/api/browser/agent/status?tabId=${tabId}`)).body).toMatchObject({ url: `${site.base}/apps`, title: 'Your apps' });
    for (const name of ['console', 'network', 'snapshot']) expect((await asAgent('POST', `/api/browser/agent/${name}`, { tabId })).status).toBe(200);
    await asAgent('GET', '/api/browser/agent/tabs');

    const rows = getOverdeckDatabase().prepare('SELECT * FROM agent_requests').all();
    expect(rows).toHaveLength(1);
    const sinks = { logged, rows, activity: emitActivityEntry.mock.calls, answers, messages: messageAgent.mock.calls };
    for (const [name, sink] of Object.entries(sinks)) {
      expect(JSON.stringify(sink), name).not.toContain(PASSWORD);
      expect(JSON.stringify(sink), name).not.toContain(CODE);
    }
    await operator.leave();
  }, 90_000);

  it('ends a sign-in in a window only when that window is closed, also when the first page has moved on', async () => {
    const { tabId, requestId } = await ask('window', 'Window site');
    const operator = await person(tabId);
    await operator.click(BUTTON);
    const windowId = await vi.waitFor(async () => {
      const { tabs } = await Effect.runPromise(service.listTabs({ includeHidden: true }));
      return tabs.find((tab) => tab.openerTabId === tabId)!.tabId;
    }, { timeout: 20_000, interval: 50 });
    await shows(windowId, '/idp/start');
    expect(await asAgent('POST', '/api/browser/agent/snapshot', { tabId: windowId })).toMatchObject({ status: 409, body: { error: 'browser_sign_in_pending' } });

    const inWindow = await person(windowId);
    await inWindow.click(BUTTON);
    await shows(tabId, '/apps');
    expect(await result(requestId, LONG_LOOK_MS)).toBe('pending');
    await inWindow.click(BUTTON);
    expect(await result(requestId)).toBe('signed-in');
    await operator.leave();
  }, 90_000);

  it('keeps two sign-ins apart: one ends after its second page, the other when its tab is closed', async () => {
    const pages = await ask('pages', 'Two pages');
    const closed = await ask('mail', 'Closed halfway');
    const [first, second] = [await person(pages.tabId), await person(closed.tabId)];
    await second.fill(FIRST_FIELD, 'ada');

    await first.fill(FIRST_FIELD, 'ada');
    await first.click(BUTTON);
    await shows(pages.tabId, '/login/password');
    await pause(LONG_LOOK_MS);
    expect(await result(pages.requestId, 1)).toBe('pending');
    await first.fill(FIRST_FIELD, PASSWORD);
    await first.click(BUTTON);
    expect(await result(pages.requestId)).toBe('signed-in');
    expect(await result(closed.requestId, 1)).toBe('pending');

    await Effect.runPromise(service.closeTab(closed.tabId));
    expect(await result(closed.requestId)).toBe('tab-closed');
    await first.leave();
    await second.leave();
  }, 90_000);
});
