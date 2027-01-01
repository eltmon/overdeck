import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, symlink, unlink } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createViteCacheDir, pdfjsAssetsAlias, removeViteCacheDir } from '../fixtures/vite-harness.js';

type ViteDevServer = {
  listen: () => Promise<void> | void;
  close: () => Promise<void> | void;
  httpServer?: { address: () => AddressInfo | string | null };
};

const require = createRequire(import.meta.url);
let vite: ViteDevServer;
let viteCacheDir: string | undefined;
let browser: Browser;
let baseUrl: string;
let linkedFrontendNodeModules = false;
const linkedFrontendPackages: string[] = [];
const projectRoot = process.cwd();
const frontendRoot = join(projectRoot, 'src/dashboard/frontend');
const packageResolutionRoots = [
  frontendRoot,
  projectRoot,
  join(projectRoot, 'node_modules/.bun/node_modules'),
  resolve(projectRoot, '../..'),
  resolve(projectRoot, '../../node_modules/.bun/node_modules'),
];

function resolvePackage(specifier: string): string {
  return require.resolve(specifier, { paths: packageResolutionRoots });
}

function resolvePackageDir(specifier: string): string {
  if (specifier === '@overdeck/contracts') {
    return join(projectRoot, 'packages/contracts');
  }
  try {
    const packageJsonPath = resolvePackage(`${specifier}/package.json`);
    return packageJsonPath.slice(0, -'/package.json'.length);
  } catch {
    try {
      const entryPath = resolvePackage(specifier);
      const nodeModulesPart = `/node_modules/${specifier}/`;
      const index = entryPath.lastIndexOf(nodeModulesPart);
      if (index !== -1) return entryPath.slice(0, index + nodeModulesPart.length - 1);
    } catch {
      // Fall through to filesystem probing below.
    }
    for (const root of packageResolutionRoots) {
      const packagePath = join(root, ...specifier.split('/'));
      if (existsSync(packagePath)) return packagePath;
    }
    throw new Error(`Unable to resolve package root for ${specifier}`);
  }
}

function resolvePackageStoreRoot(): string {
  for (const root of packageResolutionRoots) {
    try {
      require.resolve('react/package.json', { paths: [root] });
      return root;
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('Unable to resolve frontend package store root');
}

async function ensureFrontendNodeModules(): Promise<void> {
  const nodeModulesPath = join(frontendRoot, 'node_modules');
  try {
    await lstat(nodeModulesPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await symlink(resolvePackageStoreRoot(), nodeModulesPath, 'dir');
    linkedFrontendNodeModules = true;
    return;
  }

  const packageJson = JSON.parse(await readFile(join(frontendRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const dependencies = Object.keys({
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  });
  for (const dependency of dependencies) {
    const packagePath = join(nodeModulesPath, ...dependency.split('/'));
    try {
      await lstat(packagePath);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dependency.startsWith('@')) {
      await mkdir(join(nodeModulesPath, dependency.split('/')[0]), { recursive: true });
    }
    await symlink(resolvePackageDir(dependency), packagePath, 'dir');
    linkedFrontendPackages.push(packagePath);
  }
}

const renderPoll = { timeout: 10_000, interval: 100 };
const now = '2026-05-18T00:00:00.000Z';

const issue = {
  id: 'PAN-1148',
  identifier: 'PAN-1148',
  title: 'Styleguide conformance issue',
  status: 'In Progress',
  state: 'in_progress',
  priority: 2,
  labels: ['styleguide'],
  url: 'https://example.com/PAN-1148',
  createdAt: now,
  updatedAt: now,
  project: { id: 'pan', name: 'Overdeck', color: 'var(--primary)' },
};

const agent = {
  id: 'agent-pan-1148',
  issueId: 'PAN-1148',
  role: 'work',
  status: 'running',
  runtime: 'claude-code',
  harness: 'claude-code',
  model: 'claude-opus-4-7',
  startedAt: now,
  lastActivity: now,
  consecutiveFailures: 0,
  killCount: 0,
};

const feature = {
  issueId: 'PAN-1148',
  title: 'Styleguide conformance issue',
  projectName: 'Overdeck',
  branch: 'feature/pan-1148',
  status: 'In Progress',
  stateLabel: 'In Progress',
  agentStatus: 'running',
  hasPlanning: true,
  hasPrd: true,
  hasState: true,
  isShadow: false,
  cost: 1.25,
  sessions: [{
    sessionId: 'agent-pan-1148',
    type: 'work',
    role: 'work',
    presence: 'active',
    consecutiveFailures: 0,
    queuedMailCount: 2,
  }],
  resourceSources: ['workspace', 'branch'],
  resourceDetails: {
    hasWorkspace: true,
    localBranchCount: 1,
    remoteBranchCount: 1,
    tmuxSessionCount: 1,
    prs: [],
    hasXbrief: true,
    hasBeads: true,
    dockerContainerCount: 0,
  },
};

const snapshot = {
  sequence: 1,
  timestamp: now,
  agents: [agent],
  specialists: [],
  agentRuntimeById: {},
  derivedIssueStates: [{ issueId: 'PAN-1148', state: 'working' }],
  // The fixture's work agent is a live backend pane under the derived read model.
  // Without it the row has the WORK STOPPED badge (`stoppedAgent`).
  backendPanes: [{ id: 'pane-pan-1148', issue: 'PAN-1148', role: 'work', harness: 'claude-code', model: 'claude-sonnet-5', state: 'working' }],
  resources: null,
  issues: [issue],
  channelPermissionRequests: [],
  scanProgress: null,
  enrichStats: null,
  enrichProgressBySessionId: {},
  embedProgressBySessionId: {},
};

declare global {
  interface Window {
    __sawIssueDetails?: boolean;
    __skeletonAt?: number | null;
    __titleAt?: number | null;
  }
}

interface RouteOptions {
  snapshotIssues?: unknown[];
  issueReadDelayMs?: number;
  /** The work agent of the issue has stopped: no pane, and its record says so. */
  stoppedAgent?: boolean;
}

async function newContext(options: RouteOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext();
  const snapshotFixture = {
    ...snapshot,
    issues: options.snapshotIssues ?? snapshot.issues,
    ...(options.stoppedAgent ? { agents: [{ ...agent, status: 'stopped' }], backendPanes: [] } : {}),
  };
  await context.addInitScript(({ snapshotFixture, featureFixture, issueFixture, issueReadDelayMs }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: snapshotFixture, timestamp: new Date().toISOString() }));

    window.__sawIssueDetails = false;
    window.__skeletonAt = null;
    window.__titleAt = null;
    const observer = new MutationObserver(() => {
      if (document.body?.innerText.includes('Issue details')) window.__sawIssueDetails = true;
      if (window.__skeletonAt === null && document.querySelector('[data-testid="issue-title-skeleton"]')) {
        window.__skeletonAt = performance.now();
      }
      const drawerTitle = document.querySelector('[data-testid="issue-drawer"] h2');
      if (window.__titleAt === null && drawerTitle?.textContent === issueFixture.title) {
        window.__titleAt = performance.now();
      }
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true });

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const path = new URL(url, window.location.origin).pathname;
      const search = new URL(url, window.location.origin).search;
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

      if (path === '/api/dashboard/session') return json({ ok: true });
      if (path === '/api/version') return json({ version: 'test', supervisorUrl: null });
      if (path === '/api/tracker-status') return json({ primary: 'github', configured: [] });
      if (path === '/api/cloister/status') return json({
        running: true,
        lastCheck: new Date().toISOString(),
        summary: { active: 1, stale: 0, warning: 0, stuck: 0, total: 1 },
        agentsNeedingAttention: [],
      });
      // The /agents route is a gated experimental nav surface — enable the
      // flag so the route renders its FleetAgentsView instead of redirecting
      // to /home. See src/lib/experimentalFeatures.ts (EXPERIMENTAL_TAB_IDS).
      if (path === '/api/settings') return json({ tts: { enabled: false }, experimental: { experimentalFeatures: true } });
      // PAN-4197: /agents opens the Live view (?scope=live); History is the
      // PAN-3920 Agents Directory. Both read this fixture.
      if (path === '/api/agent-directory') return json({
        generatedAt: new Date().toISOString(),
        windowHours: 24,
        entries: [{
          id: 'agent-pan-1148', kind: 'agent', label: 'work · PAN-1148', location: 'local', projectKey: 'overdeck',
          issueId: 'PAN-1148', issueTitle: 'Styleguide conformance issue', parentId: null, role: 'work', harness: 'claude-code', model: 'claude-opus-4-7',
          state: 'working', startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(),
          costUsd: null, source: 'overdeck', transcript: { route: 'agent', agentId: 'agent-pan-1148' },
        }],
      });
      if (path === '/api/playbooks/runs') return json({ runs: [], mayDecide: false });
      if (path === '/api/tts/health') return json({ ok: true, queue: 0, model: 'test-tts' });
      if (path === '/api/deacon/status') return json({
        isRunning: true,
        config: { patrolIntervalMs: 15_000 },
        state: { specialists: {}, lastPatrol: new Date().toISOString(), patrolCycle: 1 },
        lastPatrol: { cycle: 1, timestamp: new Date().toISOString(), actions: [], massDeathDetected: false },
      });
      if (path === '/api/system/health') return json({
        severity: 'normal',
        updatedAt: new Date().toISOString(),
        summary: {
          cpuPercent: 1,
          loadAverage1m: 0.1,
          loadPerCore1m: 0.01,
          totalMemoryBytes: 16_000_000_000,
          usedMemoryBytes: 4_000_000_000,
          availableMemoryBytes: 12_000_000_000,
          memoryUsedPercent: 25,
          swapTotalBytes: 0,
          swapUsedBytes: 0,
          swapUsedPercent: 0,
          overcommitPercent: 0,
          agentCount: 1,
          workAgentCount: 1,
          planningAgentCount: 0,
          specialistSessionCount: 0,
          leakedSpecialistCount: 0,
          containerCount: 0,
          containerMemoryBytes: 0,
          overdeckMemoryBytes: 128_000_000,
          overdeckMemoryPercent: 1,
        },
        thresholds: {
          memoryAvailableWarningBytes: 4_000_000_000,
          memoryAvailableCriticalBytes: 2_000_000_000,
          swapUsedWarningPercent: 20,
          swapUsedCriticalPercent: 50,
          cpuLoadWarningPerCore: 1,
          cpuLoadCriticalPerCore: 2,
          overcommitWarningPercent: 150,
          overcommitCriticalPercent: 200,
        },
        reasons: [],
        agents: [],
        leakedSpecialists: [],
        topConsumers: [],
      });
      if (path === '/api/specialists') return json({ projects: [] });
      if (path === '/api/cliproxy/status') return json({ running: true, pid: null, checkedAt: new Date().toISOString() });
      if (path === '/api/costs/by-issue') return json({ issues: [{ issueId: 'PAN-1148', totalCost: 1.25 }] });
      if (path === '/api/costs/stream') return json({
        events: [],
        byIssue: { 'PAN-1148': [{ ts: new Date().toISOString(), model: 'opus', provider: 'anthropic', cost: 1.25, tokens: 4200 }] },
        count: 1,
      });
      if (path === '/api/metrics/summary') return json({
        today: { totalCost: 1.25, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 },
        topSpenders: { agents: [{ agentId: 'agent-pan-1148', cost: 1.25 }], issues: [{ issueId: 'PAN-1148', cost: 1.25 }] },
      });
      if (path === '/api/issues/resource-allocated') return json([featureFixture]);
      if (path === '/api/backlog/issue-state') return json({
        issueId: new URL(url, window.location.origin).searchParams.get('issueId') ?? 'PAN-1148',
        state: {
          ready: true,
          planned: true,
          parked: false,
          vetoed: false,
          blocksMain: false,
          inPipeline: true,
          released: true,
          objection: false,
          gate: 'auto',
        },
        gate: 'auto',
        planning: 'auto',
        inSequence: false,
      });
      if (path === '/api/registered-projects') return json([{ key: 'pan', name: 'Overdeck', path: '/tmp/overdeck' }]);
      if (path === '/api/session-trees') return json({ trees: [] });
      if (path === '/api/conversations/pending-input') return json([]);
      if (path === '/api/conversations') return json([]);
      if (path === '/api/conversations/pending-input') return json([]);
      if (path === '/api/git-activity') return json([]);
      if (path === '/api/conversations/cost' || path === '/api/conversations/cost/by-workspace') return json({ totalCost: 0, entries: [] });
      if (path === `/api/issues/${issueFixture.identifier}`) {
        if (issueReadDelayMs) await new Promise((r) => setTimeout(r, issueReadDelayMs));
        return json(issueFixture);
      }
      return json(search ? { search } : {});
    };
  }, { snapshotFixture, featureFixture: feature, issueFixture: issue, issueReadDelayMs: options.issueReadDelayMs ?? 0 });
  return context;
}

async function openRoute(path: string, options?: RouteOptions): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newContext(options);
  const page = await context.newPage();
  await page.goto(`${baseUrl}${path}`);
  return { context, page };
}

beforeAll(async () => {
  await ensureFrontendNodeModules();
  viteCacheDir = await createViteCacheDir(projectRoot, 'styleguide');
  const vitePath = resolvePackage('vite');
  const reactPath = resolvePackage('@vitejs/plugin-react');
  const { createServer } = await import(vitePath) as { createServer: (options: Record<string, unknown>) => Promise<ViteDevServer> };
  const { default: react } = await import(reactPath) as { default: () => unknown };
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    cacheDir: viteCacheDir,
    resolve: { alias: [pdfjsAssetsAlias(resolvePackage)] },
    plugins: [react(), {
      name: 'styleguide-mock-ws-transport',
      enforce: 'pre',
      transform(_code: string, id: string) {
        if (!id.includes('/src/lib/wsTransport.ts')) return null;
        return {
          code: `
            import { Effect, Stream } from 'effect';

            function cachedSnapshot() {
              const raw = localStorage.getItem('pan-snapshot-cache-v1');
              return raw ? JSON.parse(raw).data : null;
            }

            const client = new Proxy({}, {
              get(_target, prop) {
                const method = String(prop);
                if (method === 'pan.getSnapshot') return () => Effect.succeed(cachedSnapshot());
                if (method === 'pan.replayEvents') return () => Effect.succeed([]);
                if (method.startsWith('pan.subscribe')) return () => Stream.empty;
                return () => Effect.succeed(null);
              },
            });

            export class WsTransport {
              async request(execute) { return Effect.runPromise(execute(client)); }
              async requestStream(connect, listener) {
                await Effect.runPromise(Stream.runForEach(connect(client), (value) => Effect.sync(() => listener(value))));
              }
              subscribe() { return () => undefined; }
              dispose() {}
            }

            let transport = new WsTransport();
            export function getTransport() { return transport; }
            export function resetTransport() { transport = new WsTransport(); }
            export function ensureDashboardSession() { return Promise.resolve(); }
            export function rpcUrlWithPath(path) { return 'ws://127.0.0.1' + path; }
            export async function dashboardMutationJsonHeaders() { return { 'Content-Type': 'application/json' }; }
            export function subscribeFlywheelStatus() { return () => undefined; }
          `,
          map: null,
        };
      },
    }, {
      name: 'styleguide-empty-index-css',
      enforce: 'pre',
      transform(_code: string, id: string) {
        // Mirrors the real token wiring (PAN-3410): :root carries Ledger's
        // value for --font-display, and font-display consumes the variable
        // rather than a literal font name, so this proves the token chain
        // resolves end-to-end rather than asserting an unrelated stub rule.
        return id.endsWith('/src/index.css')
          ? {
              code: ':root { --font-display: "Space Grotesk", system-ui, sans-serif; } '
                + '.font-display { font-family: var(--font-display), system-ui, sans-serif; } '
                // Without the utility classes the left column's lists have no box and lie over the page (PAN-7480).
                + '[data-testid="left-column-panes"] { overflow: hidden; }',
              map: null,
            }
          : null;
      },
    }],
    server: { host: '127.0.0.1', port: 0, watch: null },
    logLevel: 'error',
  });
  await vite.listen();
  const address = vite.httpServer?.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await removeViteCacheDir(viteCacheDir);
  await Promise.all(linkedFrontendPackages.map((packagePath) => unlink(packagePath)));
  if (linkedFrontendNodeModules) {
    await unlink(join(frontendRoot, 'node_modules'));
  }
});

describe('styleguide rendered surface conformance', () => {
  it('renders shared primitives on the Pipeline route', async () => {
    const pipeline = await openRoute('/pipeline');
    await expect.poll(() => pipeline.page.locator('[data-testid="work-filter-bar"]').count(), renderPoll).toBeGreaterThan(0);
    await expect.poll(() => pipeline.page.locator('[data-component="phase-header"]').count(), renderPoll).toBeGreaterThan(0);
    await expect.poll(() => pipeline.page.locator('[data-component="issue-row"][data-issue-id="PAN-1148"]').count(), renderPoll).toBe(1);
    // PAN-8028: the word of the state is on the row's line; a badge would say it a second time.
    await expect.poll(() => pipeline.page.locator('[data-component="issue-row"][data-issue-id="PAN-1148"] [data-testid="issue-state-words"]').textContent(), renderPoll).toBe('Building');
    expect(await pipeline.page.locator('[data-component="verb-badge"]').count()).toBe(0);
    await pipeline.context.close();
  }, 45_000);

  it('renders shared primitives on the Board route', async () => {
    const board = await openRoute('/board');
    await expect.poll(() => board.page.locator('[data-component="issue-card"][data-issue-id="PAN-1148"]').count(), renderPoll).toBe(1);
    await expect.poll(() => board.page.locator('[data-component="issue-card"][data-issue-id="PAN-1148"] [data-testid="issue-state-words"]').textContent(), renderPoll).toBe('Building');
    await board.context.close();
  }, 45_000);

  it('renders shared primitives on the Command Deck route', async () => {
    const commandDeck = await openRoute('/command-deck');
    await commandDeck.page.getByText('Overdeck', { exact: true }).nth(1).click();
    // CommandDeck uses FeatureItem (not IssueRow) since the ProjectTree remodel
    await expect.poll(() => commandDeck.page.locator('[data-component="feature-item"][data-issue-id="PAN-1148"]').count(), renderPoll).toBe(1);
    await commandDeck.context.close();
  }, 45_000);

  it('renders shared primitives on the Agents Live route', async () => {
    const agents = await openRoute('/agents');
    await expect.poll(() => agents.page.locator('[data-component="agents-live-row"][data-entry-id="agent-pan-1148"]').count(), renderPoll).toBe(1);
    await agents.context.close();
  }, 45_000);

  it('renders shared primitives on the Agents History route', async () => {
    const directory = await openRoute('/agents?view=history');
    await expect.poll(() => directory.page.locator('[data-component="directory-row"][data-entry-id="agent-pan-1148"]').count(), renderPoll).toBe(1);
    await directory.context.close();
  }, 45_000);

  it('renders the issue drawer action bar on the Pipeline route', async () => {
    const drawer = await openRoute('/pipeline?issue=PAN-1148&tab=overview');
    await expect.poll(() => drawer.page.locator('[data-component="drawer-action-bar"]').count(), renderPoll).toBe(1);
    const drawerActionBar = drawer.page.locator('[data-component="drawer-action-bar"]');
    await expect.poll(() => drawerActionBar.locator('[data-testid="issue-action-menu"]').count(), renderPoll).toBe(1);
    // PAN-6327 D-3/D-4: a working issue has no next-step button in the header;
    // Message agent and Finish work and start review are in the Actions menu.
    await expect.poll(() => drawerActionBar.locator('[data-testid="issue-action-overflow-button"]').count(), renderPoll).toBe(1);
    await expect.poll(() => drawerActionBar.locator('[data-testid="issue-action-overflow-button"]').textContent(), renderPoll).toContain('Actions');
    await expect.poll(() => drawerActionBar.locator('[data-testid="issue-action-tell"]').count(), renderPoll).toBe(0);
    await expect.poll(() => drawerActionBar.locator('[data-testid="issue-action-doneWork"]').count(), renderPoll).toBe(0);
    await drawerActionBar.locator('[data-testid="issue-action-overflow-button"]').click();
    const actionsMenu = drawer.page.locator('[data-testid="issue-action-overflow-menu"]');
    await expect.poll(() => actionsMenu.locator('[data-testid="issue-action-tell"]').count(), renderPoll).toBeGreaterThan(0);
    await expect.poll(() => actionsMenu.locator('[data-testid="issue-action-doneWork"]').count(), renderPoll).toBeGreaterThan(0);
    await expect.poll(() => drawerActionBar.locator('[data-testid="drawer-action-reset"]').count(), renderPoll).toBe(0);
    await expect.poll(() => drawerActionBar.locator('[data-testid="drawer-action-stop"]').count(), renderPoll).toBe(0);
    await drawer.context.close();
  }, 45_000);

  it('agents page opens Live, links to History and back, and Start agent navigates to board', async () => {
    const { context, page } = await openRoute('/agents');

    await expect.poll(() => page.locator('[data-component="agents-live"]').count(), renderPoll).toBe(1);

    await page.getByRole('link', { name: 'History' }).click();
    await expect.poll(() => page.url(), renderPoll).toContain('view=history');
    await expect.poll(() => page.locator('[data-component="agents-directory"]').count(), renderPoll).toBe(1);

    await page.getByRole('link', { name: 'Live' }).click();
    await expect.poll(() => page.url(), renderPoll).not.toContain('view=');
    await expect.poll(() => page.locator('[data-component="agents-live"]').count(), renderPoll).toBe(1);

    await page.getByRole('button', { name: 'Start agent' }).click();
    await expect.poll(() => page.url(), renderPoll).toBe(`${baseUrl}/work/board`);

    await context.close();
  }, 45_000);

  it('enforces visual contracts from the style guide (grid, badge tokens, drawer title font)', async () => {
    // A row has a badge only for a fact about its agent (PAN-8028).
    const { context, page } = await openRoute('/pipeline', { stoppedAgent: true });
    const row = page.locator('[data-component="issue-row"][data-issue-id="PAN-1148"]');
    await expect.poll(() => row.count(), renderPoll).toBe(1);
    const grid = await row.evaluate((node) => window.getComputedStyle(node).gridTemplateColumns);
    expect(grid).toBe('14px 92px 14px 1fr 220px 84px 26px');

    const badges = page.locator('[data-component="verb-badge"]');
    await expect.poll(() => badges.count(), renderPoll).toBeGreaterThan(0);
    expect(await badges.first().textContent()).toContain('WORK STOPPED');
    expect(await badges.first().getAttribute('class')).toMatch(/\bbg-transparent\b.*\bborder-/);
    // The colored badges have their tokens; the Help menu's color key shows one of each color.
    await page.getByRole('button', { name: 'Help', exact: true }).first().click();
    await page.getByText('What the colors mean').click();
    const colored = page.locator('table[aria-label="What the colors mean"] [data-component="verb-badge"]');
    await expect.poll(() => colored.count(), renderPoll).toBe(5);
    for (const badgeClass of await colored.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('class')))) {
      expect(badgeClass).toMatch(/\bbadge-bg-/);
      expect(badgeClass).toMatch(/\bbadge-border-/);
    }
    await context.close();

    const drawer = await openRoute('/pipeline?issue=PAN-1148&tab=overview');
    const drawerTitle = drawer.page.locator('[data-testid="issue-drawer"] h2');
    await expect.poll(() => drawerTitle.count(), renderPoll).toBe(1);
    const drawerFont = await drawerTitle.evaluate((node) => window.getComputedStyle(node).fontFamily);
    expect(drawerFont.split(',')[0]?.replace(/["']/g, '').trim()).toBe('Space Grotesk');
    await drawer.context.close();

    // PAN-5293: the Command Deck tree head moved to the left column; the
    // selected project's name in the project switcher carries the display font.
    const commandDeck = await openRoute('/command-deck');
    const treeTitle = commandDeck.page.getByTestId('project-switcher-name').first();
    await expect.poll(() => treeTitle.count(), renderPoll).toBe(1);
    const treeTitleFont = await treeTitle.evaluate((node) => window.getComputedStyle(node).fontFamily);
    expect(treeTitleFont.split(',')[0]?.replace(/["']/g, '').trim()).toBe('Space Grotesk');
    await commandDeck.context.close();
  }, 45_000);

  it('renders the drawer title from the per-issue read when the issue list lacks it', async () => {
    const { context, page } = await openRoute('/pipeline?issue=PAN-1148&tab=overview', { snapshotIssues: [], issueReadDelayMs: 300 });
    const drawerTitle = page.locator('[data-testid="issue-drawer"] h2');

    // Measure from the skeleton, not from goto, so Vite dev-server module
    // loading on a slow CI runner does not count against the 1s budget.
    await expect.poll(() => drawerTitle.textContent(), renderPoll).toBe(issue.title);
    const skeletonAt = await page.evaluate(() => window.__skeletonAt);
    const titleAt = await page.evaluate(() => window.__titleAt);
    const sawIssueDetails = await page.evaluate(() => window.__sawIssueDetails);

    expect(typeof titleAt).toBe('number');
    // PAN-6444: IssueDrawer mounts only through lazy(), so on a slow dev
    // server its chunk can take far longer than the 300 ms per-issue read.
    // lib/bootRequests.ts's pre-mount prefetch (PAN-5178) can then resolve
    // before the drawer ever mounts, and the title renders directly from
    // the already-warm cache with no skeleton step — a valid outcome, not
    // a regression: the title still reads from the per-issue read; only
    // the skeleton-to-title budget applies when a skeleton actually shows.
    if (skeletonAt !== null) {
      expect(typeof skeletonAt).toBe('number');
      expect((titleAt as number) - (skeletonAt as number)).toBeLessThan(1000);
    }
    expect(sawIssueDetails).not.toBe(true);

    await context.close();
  }, 45_000);
});
