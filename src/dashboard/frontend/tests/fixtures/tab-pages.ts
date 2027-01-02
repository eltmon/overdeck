/**
 * The page of each path in `TAB_PATHS`, for the audit (PAN-7927) and the structure check (PAN-8432).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { TAB_PATHS } from '../../src/App/routes.js';
import { fetchForRoute } from './route-teardown.js';
import { seedEmptySnapshot } from './snapshot-cache.js';
import type { ThemePage } from './theme-pages.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP = { width: 1280, height: 900 };

const json = (page: Page, path: string | RegExp, body: unknown) => page.route(path, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: body }) : route.fallback()));
const AT = '2026-12-23T12:00:00.000Z';
const ranked = (issueId: string, rank: number) => ({
  issueId, title: `Keep the page readable (${issueId})`, rank, place: rank, line: rank, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 90 - rank, condition: 'ok',
  dependsOn: [], effectiveZones: [], suggestedZones: [], why: 'Other pages wait for this one.', gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true,
  state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, epic: false, gate: 'auto' },
});
const BOOK = {
  id: 'book-active', name: 'December intake', status: 'ready', phase: 'active', queuePosition: 1, finished: false, settings: { laneAConcurrency: 2, posture: 'open' }, createdAt: AT, updatedAt: AT,
  items: [{ issue: 'PAN-301', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: AT, addedBy: 'operator' }],
  progress: { total: 1, landed: 0, drained: false, items: [{ issue: 'PAN-301', closed: false, parked: false, terminal: false }] }, validation: { blocks: [], warns: [] },
};

/** Short seeds after the specs of each page; the other paths open empty and are recorded by the audit with `seeded: false`. */
export const SEEDS: Record<string, (page: Page) => Promise<void>> = {
  backlog: async (page) => {
    await json(page, '**/api/backlog/sequence*', { nodes: [1, 2, 3, 4].map((n) => ranked(`PAN-730${n}`, n)), edges: [], zones: [], unranked: [], project: 'overdeck', autoPickupBacklog: false, slots: { inUse: 4, free: 1 } });
    await json(page, '**/api/backlog/sequencer-status*', { running: false, total: 0, processed: 0, startedAt: null });
    await json(page, '**/api/orders*', { books: [] });
  },
  flywheel: async (page) => {
    await json(page, '**/api/flywheel/status', JSON.parse(readFileSync(join(HERE, 'flywheel-board-status.json'), 'utf8')));
    await json(page, /\/api\/orders(\?|$)/, { books: [BOOK] });
    await json(page, '**/api/merge-train/config', { auto_pickup_backlog: false, require_uat_before_merge: true, merge_train_enabled: true, batch_size: 3, batch_wait_minutes: 30 });
    await json(page, '**/api/merge-train/board*', { masterEnabled: true, projects: [] });
  },
  orders: async (page) => {
    await json(page, '**/api/registered-projects', [{ key: 'overdeck', name: 'Overdeck', path: '/home/dev/overdeck' }]);
    await json(page, /\/api\/orders(\?|$)/, { books: [{ ...BOOK, project: 'overdeck', projectName: 'Overdeck' }], project: 'overdeck', projectName: 'Overdeck', reading: 0, failed: [] });
  },
  health: async (page) => {
    await json(page, '**/api/health/agents', ['healthy', 'idle', 'waiting', 'warning', 'stalled'].map((status, n) => ({ id: `agent-pan-${n}`, status, reasons: [] })));
    await json(page, '**/api/specialists/projects', []);
  },
};

/** The page at `path`, with the seed of `tab` if it has one. */
export const tabPage = (tab: string, path: string): ThemePage => ({
  id: `tab-${tab}`, viewport: DESKTOP, open: async (page, baseUrl) => {
    await seedEmptySnapshot(page);
    await page.addInitScript(() => {
      localStorage.setItem('overdeck:ui-mode', 'advanced');
      localStorage.setItem('overdeck:bots-hint-seen', '1');
    });
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
    // Without this an experimental page sends the browser to Home.
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
      if (fetched) await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
    });
    await SEEDS[tab]?.(page);
    await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('main, [role="main"], #root > *').first()).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_500);
  },
});

export const TABS: ThemePage[] = Object.entries(TAB_PATHS).map(([tab, path]) => tabPage(tab, path));
