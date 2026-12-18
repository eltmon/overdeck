/**
 * The issue's pipeline rows are the issue workspace (PAN-3917 FR-5 / AC-7,
 * PAN-5246 FR-11).
 *
 * The issue view's pipeline rows ARE the terminal backend's panes in that
 * issue's workspace, rendered from their `role`, `harness` and `model`
 * metadata tokens. A reviewer spawned by `pan handoff --issue` carries
 * `role: 'review'`, so it renders as the issue's Review row in the Details
 * pipeline table and as a live Review phase in the strip — never as a loose
 * conversation.
 *
 * Drives the real Stage issue route against route mocks; no live server.
 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, symlink, unlink } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRecordingLogger, createViteCacheDir, pdfjsAssetsAlias, removeViteCacheDir } from '../fixtures/vite-harness.js';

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
  if (specifier === '@overdeck/contracts') return join(projectRoot, 'packages/contracts');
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
  for (const dependency of Object.keys({ ...packageJson.dependencies, ...packageJson.devDependencies })) {
    const packagePath = join(nodeModulesPath, ...dependency.split('/'));
    try {
      await lstat(packagePath);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dependency.startsWith('@')) {
      await mkdir(join(nodeModulesPath, dependency.split('/')[0]!), { recursive: true });
    }
    await symlink(resolvePackageDir(dependency), packagePath, 'dir');
    linkedFrontendPackages.push(packagePath);
  }
}

const renderPoll = { timeout: 20_000, interval: 100 };
const viteLog: string[] = [];
const now = '2026-09-18T00:00:00.000Z';
const ISSUE = 'PAN-9101';

const issue = {
  id: ISSUE,
  identifier: ISSUE,
  title: 'Issue tree renders backend panes',
  status: 'In Review',
  state: 'in_review',
  priority: 2,
  labels: [],
  url: `https://example.com/${ISSUE}`,
  createdAt: now,
  updatedAt: now,
  project: { id: 'overdeck', name: 'Overdeck', color: 'var(--primary)' },
};

/**
 * Two panes in the issue workspace. The reviewer was spawned by
 * `pan handoff --issue` — the backend knows it only by its metadata tokens.
 */
const backendPanes = [
  {
    id: 'pane-work-9101',
    issue: ISSUE,
    role: 'work',
    harness: 'claude-code',
    model: 'claude-sonnet-5',
    state: 'working',
    terminalId: 'overdeck:pan-9101.0',
    workspace: 'pan-9101',
  },
  {
    id: 'pane-review-9101',
    issue: ISSUE,
    role: 'review',
    harness: 'claude-code',
    model: 'claude-opus-5',
    state: 'working',
    terminalId: 'overdeck:pan-9101.1',
    workspace: 'pan-9101',
  },
];

const snapshot = {
  sequence: 1,
  timestamp: now,
  agents: [],
  specialists: [],
  agentRuntimeById: {},
  derivedIssueStates: [],
  backendPanes: [],
  derivedIssueStates: [{
    issueId: ISSUE,
    state: 'in-review',
    pr: { url: 'https://github.com/eltmon/overdeck/pull/9101', number: 9101, reviewState: 'REVIEW_REQUIRED', checks: 'pending', mergeable: true },
    branch: { name: 'feature/pan-9101', aheadOfMain: 4, pushed: true },
  }],
  backendPanes,
  resources: null,
  issues: [issue],
  channelPermissionRequests: [],
  scanProgress: null,
  enrichStats: null,
  enrichProgressBySessionId: {},
  embedProgressBySessionId: {},
};

async function newContext(): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addInitScript(({ snapshotFixture, issueId }) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: snapshotFixture, timestamp: new Date().toISOString() }));
    window.fetch = async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
      const path = new URL(url, window.location.origin).pathname;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (path === '/api/version') return json({ version: 'test', supervisorUrl: null });
      if (path === '/api/dashboard/session') return json({ ok: true });
      if (path === '/api/settings') return json({ tts: { enabled: false } });
      if (path === '/api/tracker-status') return json({ primary: 'github', configured: [] });
      if (path === '/api/registered-projects') return json([{ key: 'overdeck', name: 'Overdeck', path: '/tmp/overdeck' }]);
      // No session-tree rows and no conversations: everything the tree shows
      // must come from the backend pane inventory.
      if (path === '/api/session-trees') return json({ trees: [] });
      if (path === '/api/conversations' || path === '/api/conversations/pending-input') return json([]);
      if (path === '/api/git-activity') return json([]);
      if (path === '/api/conversations/cost' || path === '/api/conversations/cost/by-workspace') return json({ totalCost: 0, entries: [] });
      if (path === '/api/costs/stream') return json({ events: [], byIssue: {}, count: 0 });
      if (path === '/api/activity') return json([]);
      if (path === '/api/decisions') return json([]);
      if (path === '/api/confirmations') return json([]);
      if (path === '/api/issues/resource-allocated') return json([]);
      if (path === `/api/command-deck/activity/${issueId}`) return json({ sections: [] });
      if (path === `/api/issues/${issueId}/pr`) return json(null);
      if (path === `/api/issues/${issueId}/check-runs`) return json({ summary: { total: 0, passed: 0 }, checkRuns: [] });
      if (path === '/api/costs/by-issue') return json({ issues: [] });
      return json({});
    };
  }, { snapshotFixture: snapshot, issueId: ISSUE });
  return context;
}

async function openCockpit(): Promise<{ context: BrowserContext; page: Page; pageErrors: string[]; failures: string[] }> {
  const context = await newContext();
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const failures: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => { if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`); });
  page.on('requestfailed', (request) => failures.push(`failed ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`));
  await page.goto(`${baseUrl}/command-deck/overdeck/${ISSUE}`);
  return { context, page, pageErrors, failures };
}

/** Wait for the Details tab; on timeout, fail with what the page and Vite saw (PAN-5298). */
async function waitForDetailsTab(page: Page, failures: string[], pageErrors: string[]): Promise<void> {
  const detailsTab = page.locator('[data-testid="drawer-tab-overview"]');
  try {
    await expect.poll(() => detailsTab.count(), renderPoll).toBe(1);
  } catch (error) {
    const section = (title: string, lines: string[]) => `${title} (${lines.length}):\n${lines.join('\n') || '  none'}`;
    throw new Error([
      'The Stage issue view never rendered its Details tab.',
      section('Failed requests', failures),
      section('Page errors', pageErrors),
      section('Vite log, last 40 lines', viteLog.slice(-40)),
    ].join('\n\n'), { cause: error });
  }
}

beforeAll(async () => {
  await ensureFrontendNodeModules();
  viteCacheDir = await createViteCacheDir(projectRoot, 'issue-tree');
  const vitePath = resolvePackage('vite');
  const reactPath = resolvePackage('@vitejs/plugin-react');
  const { createServer, createLogger } = await import(vitePath) as {
    createServer: (options: Record<string, unknown>) => Promise<ViteDevServer>;
    createLogger: Parameters<typeof createRecordingLogger>[0];
  };
  const { default: react } = await import(reactPath) as { default: () => unknown };
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    // A private optimizer cache (PAN-5298) and vite.config.ts's pdfjs alias
    // (PAN-5246): see tests/e2e/fixtures/vite-harness.ts.
    cacheDir: viteCacheDir,
    resolve: { alias: [pdfjsAssetsAlias(resolvePackage)] },
    plugins: [react(), {
      name: 'issue-tree-mock-ws-transport',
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
          `,
          map: null,
        };
      },
    }, {
      name: 'issue-tree-empty-index-css',
      enforce: 'pre',
      transform(_code: string, id: string) {
        return id.endsWith('/src/index.css') ? { code: ':root { --font-display: system-ui, sans-serif; }', map: null } : null;
      },
    }],
    server: { host: '127.0.0.1', port: 0, watch: null },
    logLevel: 'info',
    customLogger: createRecordingLogger(createLogger, viteLog),
  });
  await vite.listen();
  const address = vite.httpServer?.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await removeViteCacheDir(viteCacheDir);
  await Promise.all(linkedFrontendPackages.map((packagePath) => unlink(packagePath)));
  if (linkedFrontendNodeModules) await unlink(join(frontendRoot, 'node_modules'));
});

describe('the issue tree is the issue workspace', () => {
  it('renders a Herdr-spawned reviewer as the Review row with its model tag', async () => {
    const { context, page, pageErrors, failures } = await openCockpit();
    try {
      // Open Details by clicking its tab: nothing verifies that the Command
      // Deck's routing keeps a ?tab= query string until the frame mounts.
      await waitForDetailsTab(page, failures, pageErrors);
      const detailsTab = page.locator('[data-testid="drawer-tab-overview"]');
      await detailsTab.click();
      const table = page.locator('[data-testid="drawer-details-pipeline"]');
      await expect.poll(() => table.count(), renderPoll).toBe(1);

      // The reviewer pane is the issue's Review row, tagged with the model the
      // backend reported for it — not a loose conversation somewhere else.
      const review = table.locator('tr[data-phase="review"]');
      await expect.poll(() => review.innerText(), renderPoll).toMatch(/opus-5/);
      expect(await review.innerText()).toMatch(/Running now/);

      // Its work pane sits alongside it, tagged with its own model.
      expect(await table.locator('tr[data-phase="work"]').innerText()).toMatch(/sonnet-5/);

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it('takes its rows from the pane inventory alone', async () => {
    const { context, page, pageErrors, failures } = await openCockpit();
    try {
      await waitForDetailsTab(page, failures, pageErrors);
      const detailsTab = page.locator('[data-testid="drawer-tab-overview"]');
      await detailsTab.click();
      const table = page.locator('[data-testid="drawer-details-pipeline"]');
      await expect.poll(() => table.count(), renderPoll).toBe(1);
      await expect.poll(() => table.locator('tr[data-phase="review"]').innerText(), renderPoll).toMatch(/opus-5/);

      // Exactly one Review row: the pane, with no session-tree ghost beside it
      // (/api/session-trees answers empty in this fixture).
      expect(await table.locator('tr[data-phase="review"]').count()).toBe(1);

      // Both panes report `working`, so the strip shows both phases live.
      const strip = page.locator('[data-testid="drawer-pipeline-strip"]');
      expect(await strip.locator('[data-phase="work"]').getAttribute('data-kind')).toBe('live');
      expect(await strip.locator('[data-phase="review"]').getAttribute('data-kind')).toBe('live');

      // The pane id is backend bookkeeping; it never surfaces.
      expect(await page.getByText('pane-review-9101', { exact: false }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});
