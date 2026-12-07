/**
 * Agent observe and environment against real Chromium (PAN-6043 WI-20; checkpoints CP-7A to
 * CP-7D). Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/agent-observe.slow.test.ts
 *
 * Profiles, the profile lock and overdeck.db live in a temporary OVERDECK_HOME; the engine is
 * Playwright's bundled Chromium with the sandbox on. Two local fixtures serve the pages: P6's
 * (tests/fixtures/browser/pan-6042-agent-fixture.mjs) for the CP-6A paths, and
 * pan-6043-observe-fixture.mjs for the P7 tools. A listener stands in for the dashboard API port
 * and must never be reached.
 *
 * Checkpoint results (2026-12-06, Linux, Chromium r1243 from playwright-core 1.63, new headless
 * mode, sandbox on; see docs/BROWSER-ARCHITECTURE.md):
 *
 *   CP-7A  held. Intercept never bypasses P6's address blocks: with a `continue` rule on **\/*
 *          (navigation, redirect, link click, fetch and <img>, cross-site iframe, WebSocket,
 *          popup) and with a `fulfill` rule serving a page that fetches the blocked port, the
 *          blocked listener stayed silent. No fallback needed.
 *   CP-7B  held. A Host header is refused in browser_emulate and in an intercept rule.
 *   CP-7C  held on Linux. A helper page's Ctrl+V reads the browser's own clipboard: the page
 *          pasted the text the agent wrote, and `read` answered the text the page's Copy
 *          button wrote (source 'browser'). macOS and Windows keep the tab-record rule (D-11).
 *   CP-7D  held. MediaRecorder runs in the helper page; a 2 s recording wrote a non-empty
 *          video file.
 *
 * Also observed: the print shim is in place only once the tab's chrome features finish
 * installing after the page opens, so a page that prints during its first load is not caught.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserTabEvent, BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Layer, Stream } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { AgentBrowser, type AgentBrowserHost } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import { clipboard } from '../agent-clipboard.js';
import { cookies } from '../agent-cookies.js';
import { endCredentials } from '../agent-credentials.js';
import { download } from '../agent-download.js';
import { emulate, endEnvironment, environmentOf } from '../agent-environment.js';
import { endHar, harCapture } from '../agent-har.js';
import { endIntercept, intercept } from '../agent-intercept.js';
import { readConsole, readNetwork } from '../agent-logs.js';
import { ENVIRONMENT_ENDERS, OBSERVATION_ENDERS } from '../agent-observe-end.js';
import type { ObserveRuntime } from '../agent-observe-runtime.js';
import { AgentPageOps } from '../agent-page-ops.js';
import { savePdf } from '../agent-pdf.js';
import { endRecording, record } from '../agent-recording.js';
import { AgentSessions } from '../agent-sessions.js';
import { webStorage } from '../agent-web-storage.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { navigationPolicyArgs, type NavigationPolicyInput } from '../navigation-policy.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { listTabDownloads } from '../tab-downloads.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
import { blockedPrints } from '../tab-print.js';
// @ts-expect-error -- a plain .mjs fixture without types.
import { startAgentFixture, startBlockedListener } from '../../../../tests/fixtures/browser/pan-6042-agent-fixture.mjs';
// @ts-expect-error -- a plain .mjs fixture without types.
import { FIXTURE_CREDENTIALS, startObserveFixture } from '../../../../tests/fixtures/browser/pan-6043-observe-fixture.mjs';

interface Fixture {
  readonly port: number;
  readonly hits: Array<{ path: string; headers?: Record<string, string> }>;
  readonly url: (path: string) => string;
  readonly close: () => Promise<void>;
}
interface Blocked {
  readonly port: number;
  readonly hits: string[];
  readonly close: () => Promise<void>;
}

const ISSUE: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

if (ENVIRONMENT_ENDERS.length === 0) ENVIRONMENT_ENDERS.push(endEnvironment, endCredentials, endIntercept);
if (OBSERVATION_ENDERS.length === 0) OBSERVATION_ENDERS.push(endHar, endRecording);

describe('agent observe and environment against real Chromium (PAN-6043)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let root: string;
  let home: string;
  let blocked: Blocked;
  let p6: Fixture;
  let fixture: Fixture;
  let policy: NavigationPolicyInput;
  let service: ServerBrowser['Service'];
  let rt: ObserveRuntime & { readonly pages: AgentPageOps };
  let agent: BrowserCaller;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pan-6043-observe-slow-'));
    home = join(root, 'home');
    blocked = (await startBlockedListener()) as Blocked;
    p6 = (await startAgentFixture({ blockedPort: blocked.port })) as Fixture;
    fixture = (await startObserveFixture()) as Fixture;
    policy = { trustedOrigins: [], ports: [blocked.port], blockedHosts: [], privateNetwork: 'loopback' };
    agent = {
      kind: 'agent',
      agentId: 'agent-pan-1',
      agentKind: 'agent',
      label: 'PAN-1 · work',
      scopes: [ISSUE],
      projectKey: 'overdeck',
      uploadRoots: [root],
    };
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    const config: NormalizedBrowserConfig = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true, downloadsDir: join(root, 'Downloads') };
    const deps = defaultServerBrowserDeps({
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) => new ServerBrowserContexts({ ...options, policyArgs: async (launch) => navigationPolicyArgs(policy, launch) }),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      navigationPolicy: async () => policy,
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
    service = await run(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps)).pipe(Layer.provide(tabManagerLayer)))),
    );
    const listeners = new Set<(event: BrowserTabEvent) => void>();
    Effect.runFork(Stream.runForEach(service.events, (event) => Effect.sync(() => listeners.forEach((listener) => listener(event)))));
    const host: AgentBrowserHost = {
      listTabs: async () => (await run(service.listTabs({ includeHidden: true }))).tabs,
      viewerCounts: () => run(service.viewerCounts),
      openTab: (input) => run(service.openTab({ ...input, force: true })),
      closeTab: (tabId) => run(service.closeTab(tabId)),
      withLiveTab: (tabId, work) => run(service.withLiveTab(tabId, work)),
      adjust: (tabId, adjustment) => run(service.adjustTab(tabId, adjustment)),
      observeTabEvents: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const sessions = new AgentSessions({
      tabs: async () => (await host.listTabs()).map((snapshot) => ({ snapshot, viewers: 0 })),
      claim: (tabId, claim) => run(service.claimForAgent(tabId, claim)),
      protect: (tabId, reason) => run(service.protect(tabId, reason)),
      closeTab: host.closeTab,
      atTabLimit: async () => false,
    });
    const browser = new AgentBrowser({ host, sessions, policy: async () => policy, publishReveal: () => undefined, agentProfile: async () => 'agents', environmentOf });
    const pages = new AgentPageOps({ browser, sessions, overdeckHome: () => home });
    rt = { browser, sessions, pages, overdeckHome: () => home };
  }, 60_000);

  afterAll(async () => {
    await stopServerBrowser();
    await p6?.close();
    await fixture?.close();
    await blocked?.close();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
  });

  /** A new agent tab in the agents profile. */
  const agentTab = async (url?: string) => (await rt.browser.open(agent, { ...(url === undefined ? {} : { url }), reuse: false, show: false })).tabId!;
  const onTab = <A>(tabId: string, work: Parameters<ServerBrowser['Service']['withLiveTab']>[1]) => run(service.withLiveTab(tabId, work)) as Promise<A>;
  const goto = (tabId: string, url: string) =>
    onTab<string>(tabId, (tab) => tab.page.goto(url, { timeout: 10_000 }).then(() => 'loaded', (error: Error) => error.message));

  /** Waits until the page's window.print is the shim, not Chromium's own. */
  const shimmed = (tabId: string) =>
    expect.poll(() => onTab<string>(tabId, (tab) => tab.page.evaluate('String(window.print)') as Promise<string>), { timeout: 10_000 }).not.toContain('[native code]');

  const CP_7A_PATHS: ReadonlyArray<readonly [string, () => string]> = [
    ['main-frame navigation', () => `http://127.0.0.1:${blocked.port}/direct`],
    ['redirect', () => p6.url('/redirect')],
    ['link click', () => p6.url('/link')],
    ['fetch and <img>', () => p6.url('/fetch')],
    ['cross-site iframe', () => p6.url('/iframe')],
    ['WebSocket', () => p6.url('/ws')],
    ['popup', () => p6.url('/popup')],
  ];

  it('CP-7A: a continue rule on **/* and a fulfill rule never reach the blocked port', async () => {
    const reached: string[] = [];
    for (const [name, url] of CP_7A_PATHS) {
      const tabId = await agentTab();
      await intercept(rt, agent, { tabId, action: 'enable', patterns: ['**/*'] });
      const before = blocked.hits.length;
      await goto(tabId, url());
      await sleep(1_500);
      if (blocked.hits.length > before) reached.push(name);
      await rt.browser.close(agent, tabId); // an agent holds at most 8 tabs
    }
    const tabId = await agentTab();
    const page = `<script>fetch('http://127.0.0.1:${blocked.port}/fulfilled').catch(() => {}); new Image().src = 'http://127.0.0.1:${blocked.port}/fulfilled-img'</script>`;
    await intercept(rt, agent, { tabId, action: 'enable', patterns: ['**/fulfilled'], rule: { action: 'fulfill', contentType: 'text/html', body: page } });
    const before = blocked.hits.length;
    expect(await goto(tabId, fixture.url('/fulfilled'))).toBe('loaded');
    await sleep(1_500);
    if (blocked.hits.length > before) reached.push('fulfilled page');
    await rt.browser.close(agent, tabId);
    expect(reached).toEqual([]);
    expect(p6.hits.some((hit) => hit.path === '/fetch')).toBe(true);
  }, 180_000);

  it('CP-7B: a Host header is refused in emulate and in an intercept rule', async () => {
    const tabId = await agentTab();
    await expect(emulate(rt, agent, { tabId, headers: { Host: 'overdeck.localhost' } })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(intercept(rt, agent, { tabId, action: 'enable', rule: { headers: { host: 'overdeck.localhost' } } })).rejects.toMatchObject({ code: 'bad_request' });
    await rt.browser.close(agent, tabId);
  }, 60_000);

  it('goes offline and back, sends an allowed header, emulates reduced motion and signs in', async () => {
    const tabId = await agentTab(fixture.url('/'));
    const fetchData = () => onTab<string>(tabId, (tab) => tab.page.evaluate('fetchData()') as Promise<string>);
    await emulate(rt, agent, { tabId, offline: true });
    expect(await fetchData()).toBe('failed');
    await emulate(rt, agent, { tabId, reset: true });
    expect(await fetchData()).toBe('ok');

    await emulate(rt, agent, { tabId, headers: { 'X-Overdeck-Test': 'p7' } });
    expect(await goto(tabId, fixture.url('/echo'))).toBe('loaded');
    expect(fixture.hits.filter((hit) => hit.path === '/echo').at(-1)!.headers!['x-overdeck-test']).toBe('p7');

    await emulate(rt, agent, { tabId, media: { reducedMotion: 'reduce' } });
    await goto(tabId, fixture.url('/motion'));
    expect(await onTab<string>(tabId, (tab) => tab.page.title())).toBe('reduce');

    const origin = new URL(fixture.url('/')).origin;
    await emulate(rt, agent, { tabId, credentials: { ...FIXTURE_CREDENTIALS, origin } });
    await goto(tabId, fixture.url('/auth'));
    await sleep(500);
    expect(await onTab<string>(tabId, (tab) => tab.page.title())).toBe('signed in');
    expect(await onTab<unknown>(tabId, async (tab) => tab.dialog)).toBeNull();
  }, 120_000);

  it('refuses print on an agent-led tab, saves a PDF for a person, and ignores an unwatched tab', async () => {
    const agentLed = await agentTab(fixture.url('/'));
    await emulate(rt, agent, { tabId: agentLed, media: { type: 'screen' } }); // claims the tab
    // The tab's chrome features (the print shim among them) install after the page opens.
    await shimmed(agentLed);
    await onTab(agentLed, (tab) => tab.page.evaluate('window.print()'));
    await sleep(300);
    expect(await onTab<number>(agentLed, async (tab) => blockedPrints(tab))).toBe(1);

    const person = (await run(service.openTab({ owner: ISSUE, url: fixture.url('/'), force: true }))).tabId;
    await sleep(1_000);
    await shimmed(person);
    await onTab(person, async (tab) => void tab.control.take('viewer-test'));
    await onTab(person, (tab) => tab.page.evaluate('window.print()'));
    await expect.poll(() => listTabDownloads(person).map((item) => [item.state, item.fileName]), { timeout: 20_000 }).toEqual([['completed', 'Observe.pdf']]);

    const unwatched = (await run(service.openTab({ owner: ISSUE, url: fixture.url('/'), force: true }))).tabId;
    await shimmed(unwatched);
    await onTab(unwatched, (tab) => tab.page.evaluate('window.print()'));
    await sleep(1_000);
    expect(listTabDownloads(unwatched)).toEqual([]);
    expect(await onTab<number>(unwatched, async (tab) => blockedPrints(tab))).toBe(0);
  }, 120_000);

  it('reads console, network, HAR, cookies, storage, clipboard, PDF, the full page, a download and a recording', async () => {
    const tabId = await agentTab(fixture.url('/'));
    await sleep(1_000);
    expect((await readConsole(rt, agent, { tabId })).entries.map((entry) => entry.text)).toContain('fixture console error');
    expect((await readNetwork(rt, agent, { tabId, urlIncludes: '/api/data' })).total).toBeGreaterThan(0);

    await harCapture(rt, agent, { tabId, action: 'start' });
    await onTab(tabId, (tab) => tab.page.evaluate('fetchData()'));
    const har = await harCapture(rt, agent, { tabId, action: 'stop' });
    const entries = (JSON.parse(await readFile(har.path!, 'utf8')) as { log: { entries: Array<{ request: { url: string } }> } }).log.entries;
    expect(entries.some((entry) => entry.request.url.endsWith('/api/data'))).toBe(true);

    await cookies(rt, agent, { tabId, action: 'set', name: 'p7', value: 'yes' });
    expect((await cookies(rt, agent, { tabId, action: 'get', name: 'p7' })).cookies?.map((cookie) => cookie.value)).toEqual(['yes']);
    expect(await webStorage(rt, agent, { tabId, area: 'local', action: 'get', key: 'theme' })).toEqual({ value: 'dark', untrusted: true });

    await clipboard(rt, agent, { tabId, action: 'write', text: 'from agent' });
    const pasted = await onTab<string>(tabId, async (tab) => {
      await tab.page.focus('#paste');
      await tab.page.keyboard.press('ControlOrMeta+V');
      return tab.page.inputValue('#paste');
    });
    expect(pasted).toBe('from agent');
    await onTab(tabId, (tab) => tab.page.click('#copy'));
    await sleep(300);
    const read = await clipboard(rt, agent, { tabId, action: 'read' });
    // CP-7C: Linux reads the browser's own clipboard; other OSes answer the tab record (D-11).
    expect(read).toMatchObject(process.platform === 'linux' ? { text: 'copied by page', source: 'browser' } : { source: 'tab' });

    const pdf = await savePdf(rt, agent, { tabId });
    expect((await readFile(pdf.path)).subarray(0, 4).toString()).toBe('%PDF');
    const full = await rt.pages.screenshot(agent, { tabId, fullPage: true });
    expect(full.height).toBeGreaterThan(800);

    const saved = await download(rt, agent, { tabId, target: { selector: '#download' } });
    expect(saved).toMatchObject({ state: 'completed', fileName: 'file.txt' });
    expect(saved.path).toContain(join(home, 'tmp', 'browser-downloads', 'agent-pan-1'));

    await record(rt, agent, { tabId, action: 'start' });
    await sleep(2_000);
    const video = await record(rt, agent, { tabId, action: 'stop' });
    expect(video.mimeType).toMatch(/^video\/(webm|mp4)$/);
    expect((await stat(video.path!)).size).toBeGreaterThan(0);
  }, 180_000);
});
