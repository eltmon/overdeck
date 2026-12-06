/**
 * Agent browser control against real Chromium (PAN-6042 WI-22; checkpoints CP-6A, CP-6B, CP-6C).
 * Run after `pan browser setup`:
 *
 *   VITEST_INCLUDE_SLOW=1 npx vitest run src/lib/browser/__tests__/agent-browser.slow.test.ts
 *
 * Profiles, the profile lock and overdeck.db live in a temporary OVERDECK_HOME; the engine is
 * Playwright's bundled Chromium with the sandbox on. A local fixture (tests/fixtures/browser/
 * pan-6042-agent-fixture.mjs) serves the pages; a second listener stands in for the dashboard API
 * port and must never be reached.
 *
 * CP-6A results (2026-12-06, Chromium 153 from playwright-core 1.63, new headless mode). Each cell
 * says whether the blocked listener stayed silent (blocked) or received the request (reached):
 *
 *   path                               | all layers | routing + CDP | PAC only | CDP blocks only
 *   (a) main-frame navigation          | blocked    | blocked       | reached  | blocked
 *   (b) redirect, last hop blocked     | blocked    | blocked       | reached  | blocked
 *   (c) link click                     | blocked    | blocked       | reached  | blocked
 *   (d) page fetch and <img>           | blocked    | blocked       | reached  | blocked
 *   (e) blob Worker fetch              | blocked    | blocked       | reached  | reached
 *   (f) service-worker fetch           | blocked    | blocked       | reached  | reached
 *   (g) cross-site iframe fetch        | blocked    | blocked       | reached  | reached
 *   (h) WebSocket                      | blocked    | blocked       | reached  | reached
 *   (i) popup's first navigation       | blocked    | blocked       | reached  | reached
 *   (j) trailing-dot apex host         | blocked    | blocked       | blocked  | blocked
 *
 * Findings. Chromium never sends loopback addresses (127.0.0.1, ::1) through a PAC, whatever
 * `--proxy-bypass-list=<-loopback>` says, so layer 1 blocks only names (it still resolves names
 * that point at private addresses). CP-6A fallback 1 is therefore in place: every context gets
 * Playwright request routing (`route` and `routeWebSocket`, agent-host-seams.ts), which also sees
 * service-worker requests, so service workers stay enabled. Routing misses redirect hops, so the
 * tab's document `Fetch` consumers (document-fetch.ts, navigation-gate.ts) fail a blocked document
 * instead of continuing it (`isBlockedDocument`), which also makes the CDP column block main-frame
 * documents. The test asserts the first two columns and logs the last two. CP-6B (aria-ref
 * locators) and CP-6C (an icon-only clickable gets a ref) hold without fallbacks.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserTabEvent, BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Layer, Stream } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { AgentBrowser, type AgentBrowserHost } from '../agent-browser.js';
import type { BrowserCaller } from '../agent-caller.js';
import { AgentPageOps } from '../agent-page-ops.js';
import { AgentSessions } from '../agent-sessions.js';
import { defaultEngineDeps } from '../engine.js';
import { defaultHostLockDeps } from '../host-lock.js';
import { navigationPolicyArgs, type NavigationPolicyInput } from '../navigation-policy.js';
import { defaultServerBrowserDeps, make, ServerBrowser, stopServerBrowser } from '../server-browser.js';
import { ServerBrowserContexts } from '../server-browser-contexts.js';
import { EMPTY_TAB_STORE } from '../stored-tabs.js';
import { layer as tabManagerLayer } from '../tab-manager.js';
// @ts-expect-error -- a plain .mjs fixture without types.
import { startAgentFixture, startBlockedListener } from '../../../../tests/fixtures/browser/pan-6042-agent-fixture.mjs';

interface Fixture {
  readonly port: number;
  readonly hits: Array<{ host: string; path: string }>;
  readonly url: (path: string) => string;
  readonly close: () => Promise<void>;
}
interface Blocked {
  readonly port: number;
  readonly hits: string[];
  readonly close: () => Promise<void>;
}

type Mode = 'all' | 'route' | 'pac' | 'cdp';
const APEX = 'fixture-apex.test';
const ISSUE: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
const agent: BrowserCaller = {
  kind: 'agent',
  agentId: 'agent-pan-1',
  agentKind: 'agent',
  label: 'PAN-1 · work',
  scopes: [ISSUE],
  projectKey: 'overdeck',
  uploadRoots: [],
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** CP-6A cells, logged as a table at the end. */
const CP_6A_RESULTS: Record<string, Partial<Record<Mode, string>>> = {};

describe('agent browser control against real Chromium (PAN-6042)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let root: string;
  let fixture: Fixture;
  let blocked: Blocked;
  let policy: NavigationPolicyInput;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pan-6042-agent-slow-'));
    blocked = (await startBlockedListener()) as Blocked;
    fixture = (await startAgentFixture({ blockedPort: blocked.port })) as Fixture;
    policy = { trustedOrigins: [], ports: [blocked.port], blockedHosts: [APEX], privateNetwork: 'loopback' };
  }, 30_000);

  afterAll(async () => {
    await stopServerBrowser();
    await fixture?.close();
    await blocked?.close();
    console.log(
      ['CP-6A results:', ...Object.entries(CP_6A_RESULTS).map(([path, cells]) => `  ${path}: all=${cells.all} route+cdp=${cells.route} pac=${cells.pac} cdp=${cells.cdp}`)].join('\n'),
    );
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
  });

  /** A browser host whose layers follow `mode`; `privateNetwork` overrides the policy's. */
  const buildHost = async (mode: Mode, home: string, privateNetwork: NavigationPolicyInput['privateNetwork'] = 'loopback') => {
    await stopServerBrowser();
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
    const input = { ...policy, privateNetwork };
    const config: NormalizedBrowserConfig = { ...DEFAULT_NORMALIZED_BROWSER, sandbox: true };
    const resolver = `--host-resolver-rules=MAP ${APEX} 127.0.0.1`;
    const deps = defaultServerBrowserDeps({
      readConfig: () => config,
      engineDeps: (current) => defaultEngineDeps(current),
      lockDeps: () => defaultHostLockDeps({ lockPath: join(home, 'browser', 'host.lock'), profilesDir: join(home, 'browser', 'profiles') }),
      profilesDir: () => join(home, 'browser', 'profiles'),
      createContexts: (options) =>
        new ServerBrowserContexts({
          ...options,
          // The PAC (layer 1) in `all` and `pac`; the resolver maps the apex host to the fixture.
          policyArgs: async (launch) => [...(mode === 'all' || mode === 'pac' ? navigationPolicyArgs(input, launch) : []), resolver],
          // Context routing (CP-6A fallback 1) in `all` and `route`.
          ...(mode === 'all' || mode === 'route' ? {} : { contextBlocks: undefined }),
        }),
      store: EMPTY_TAB_STORE,
      conversationExists: () => true,
      sandboxBlocked: async () => false,
      hasFonts: async () => true,
      // Layer 2 (CDP blocked URLs) and context routing read the policy; `pac` turns both off.
      navigationPolicy: async () => {
        if (mode === 'pac') throw new Error('layer 2 is off in this mode');
        return input;
      },
      now: Date.now,
      warn: () => undefined,
      host: { platform: process.platform, arch: process.arch },
      resolveProfile: async () => 'default',
      profileExists: async () => true,
    });
    return Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerBrowser;
      }).pipe(Effect.provide(Layer.effect(ServerBrowser, make(deps)).pipe(Layer.provide(tabManagerLayer)))),
    );
  };

  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

  /** The agent runtime over a host, as routes/browser-agent.ts builds it. */
  const agentRuntime = (service: ServerBrowser['Service'], viewers: Map<string, number> = new Map()) => {
    const listeners = new Set<(event: BrowserTabEvent) => void>();
    Effect.runFork(Stream.runForEach(service.events, (event) => Effect.sync(() => listeners.forEach((listener) => listener(event)))));
    const host: AgentBrowserHost = {
      listTabs: async () => (await run(service.listTabs({ includeHidden: true }))).tabs,
      viewerCounts: async () => {
        const live = await run(service.viewerCounts);
        return new Map([...live, ...viewers]);
      },
      openTab: (input) => run(service.openTab(input)),
      closeTab: (tabId) => run(service.closeTab(tabId)),
      withLiveTab: (tabId, work) => run(service.withLiveTab(tabId, work)),
      adjust: (tabId, adjustment) => run(service.adjustTab(tabId, adjustment)),
      observeTabEvents: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const sessions = new AgentSessions({
      tabs: async () => (await host.listTabs()).map((snapshot) => ({ snapshot, viewers: viewers.get(snapshot.tabId) ?? 0 })),
      claim: (tabId, claim) => run(service.claimForAgent(tabId, claim)),
      protect: (tabId, reason) => run(service.protect(tabId, reason)),
      closeTab: host.closeTab,
      atTabLimit: async () => false,
    });
    const browser = new AgentBrowser({ host, sessions, policy: async () => policy, publishReveal: () => undefined, agentProfile: async () => 'agents' });
    const pages = new AgentPageOps({ browser, sessions, overdeckHome: () => process.env.OVERDECK_HOME ?? root });
    return { browser, pages, sessions };
  };

  const PATHS: ReadonlyArray<readonly [string, () => string]> = [
    ['(a) main-frame navigation', () => `http://127.0.0.1:${blocked.port}/direct`],
    ['(b) redirect, last hop blocked', () => fixture.url('/redirect')],
    ['(c) link click', () => fixture.url('/link')],
    ['(d) page fetch and <img>', () => fixture.url('/fetch')],
    ['(e) blob Worker fetch', () => fixture.url('/worker')],
    ['(f) service-worker fetch', () => fixture.url('/sw')],
    ['(g) cross-site iframe fetch', () => fixture.url('/iframe')],
    ['(h) WebSocket', () => fixture.url('/ws')],
    ['(i) popup first navigation', () => fixture.url('/popup')],
    ['(j) trailing-dot apex host', () => `http://${APEX}.:${fixture.port}/`],
  ];

  /** Opens each CP-6A page in its own tab and records whether the blocked listener heard it. */
  const probe = async (mode: Mode) => {
    const service = await buildHost(mode, mkdtempSync(join(root, `${mode}-`)));
    const reached: string[] = [];
    for (const [name, url] of PATHS) {
      const before = blocked.hits.length;
      const apexBefore = fixture.hits.filter((hit) => hit.host.startsWith(APEX)).length;
      // force: a busy host must not refuse the launch and pass a path as "blocked".
      await run(service.openTab({ owner: ISSUE, url: url(), force: true })).catch(() => undefined);
      await sleep(2_000);
      const apexReached = fixture.hits.filter((hit) => hit.host.startsWith(APEX)).length > apexBefore;
      const heard = blocked.hits.length > before || apexReached;
      (CP_6A_RESULTS[name] ??= {})[mode] = heard ? 'reached' : 'blocked';
      if (heard) reached.push(name);
    }
    return reached;
  };

  it('blocks all ten CP-6A paths with every layer while the fixture loads', async () => {
    const reached = await probe('all');
    expect(reached).toEqual([]);
    expect(fixture.hits.some((hit) => hit.path === '/fetch')).toBe(true);
    // The service worker really registered (its script was fetched), so (f) is not blocked by default.
    expect(fixture.hits.some((hit) => hit.path === '/sw.js')).toBe(true);
  }, 120_000);

  it('blocks all ten CP-6A paths without the PAC (context routing and CDP blocks)', async () => {
    expect(await probe('route')).toEqual([]);
  }, 120_000);

  it('records what the PAC alone and the CDP blocks alone stop', async () => {
    // Logged, not asserted: neither is the defence on its own (see the table above).
    await probe('pac');
    await probe('cdp');
  }, 240_000);

  it('snapshots refs, masks the password, clicks by ref with effects, and refs an icon-only clickable', async () => {
    const service = await buildHost('all', mkdtempSync(join(root, 'agent-')));
    const { browser, pages } = agentRuntime(service);
    const opened = await browser.open(agent, { url: fixture.url('/'), reuse: false, show: false });
    expect(opened.profileId).toBe('agents');
    await sleep(1_000);
    const snapshot = await pages.snapshot(agent, {});
    const tree = String(snapshot.accessibilityTree);
    expect(tree).not.toContain('hunter2-secret');
    expect(snapshot.visibleText).not.toContain('hunter2-secret');
    const text = await pages.query(agent, { what: 'text', target: { selector: 'body' } });
    expect(String(text.value)).not.toContain('hunter2-secret');
    const value = await pages.query(agent, { what: 'value', target: { selector: '#pw' } });
    expect(value.value).not.toBe('hunter2-secret');
    // CP-6C: the icon-only div with a click handler and cursor: pointer has a ref.
    expect(tree).toMatch(/\[ref=[^\]]+\][^\n]*\[cursor=pointer\]|\[cursor=pointer\][^\n]*\[ref=/);
    // CP-6B: an aria-ref locator from the snapshot resolves and clicks.
    const ref = /button "Go" \[ref=([^\]]+)\]/.exec(tree)?.[1];
    expect(ref).toBeDefined();
    const result = await pages.act(agent, { action: 'click', target: { ref: ref! } });
    expect(result.effects.title).toEqual({ from: 'Start', to: 'Clicked' });
  }, 120_000);

  it('blocks the loopback fixture under private_network none while an agent drives the tab, and loads it after release', async () => {
    const service = await buildHost('all', mkdtempSync(join(root, 'private-')), 'none');
    const tab = await run(service.openTab({ owner: ISSUE, force: true }));
    const release = await run(service.claimForAgent(tab.tabId, { agentId: 'agent-pan-1', label: 'PAN-1 · work' }));
    await sleep(300);
    const before = fixture.hits.length;
    const blockedLoad = await run(service.withLiveTab(tab.tabId, (live) => live.page.goto(fixture.url('/'), { timeout: 10_000 }).then(() => 'loaded', (error: Error) => error.message)));
    expect(blockedLoad).not.toBe('loaded');
    expect(fixture.hits.length).toBe(before);
    release();
    await sleep(500);
    const allowed = await run(service.withLiveTab(tab.tabId, (live) => live.page.goto(fixture.url('/'), { timeout: 10_000 }).then(() => 'loaded', (error: Error) => error.message)));
    expect(allowed).toBe('loaded');
  }, 120_000);

  it('refuses an unattended default-profile tab and snapshots it while a person watches', async () => {
    const service = await buildHost('all', mkdtempSync(join(root, 'foreign-')));
    const viewers = new Map<string, number>();
    const { pages } = agentRuntime(service, viewers);
    const tab = await run(service.openTab({ owner: ISSUE, url: fixture.url('/'), force: true }));
    expect(tab.profileId).toBe('default');
    await sleep(1_000);
    await expect(pages.snapshot(agent, { tabId: tab.tabId })).rejects.toMatchObject({ code: 'browser_profile_unattended' });
    viewers.set(tab.tabId, 1);
    await expect(pages.snapshot(agent, { tabId: tab.tabId })).resolves.toMatchObject({ untrusted: true });
    await expect(pages.evaluate(agent, { tabId: tab.tabId, expression: 'document.cookie' })).rejects.toMatchObject({
      code: 'browser_evaluate_profile_denied',
    });
  }, 120_000);
});
