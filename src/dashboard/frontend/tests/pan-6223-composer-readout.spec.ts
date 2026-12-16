/**
 * The composer's limits readout lines up with the Thinking picker, in both
 * design languages (PAN-6223).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), on the pattern of
 * `pan-6195-permission-card.spec.ts` Test C (the standalone conversation
 * popout) and `pan-4523-river-bands.spec.ts` (seeding `pan-snapshot-cache-v1`
 * so the store renders without a real WS bootstrap). `npm run build` first:
 * the fixture serves the built frontend from `dist`.
 *
 * Set PAN_6223_SCREENSHOTS=<dir> to save one `after-<language>.png` per
 * design language, clipping the toolbar's right 300px; nothing is written by
 * default.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

// Resolved from the repo root, not cwd: `npx playwright test` runs from
// `src/dashboard/frontend`.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');
const SCREENSHOT_DIR = process.env.PAN_6223_SCREENSHOTS;

const CONVERSATION = {
  id: 42,
  name: 'conv-readout',
  tmuxSession: 'conv-readout',
  status: 'active',
  cwd: '/repos/overdeck',
  sessionAlive: true,
  harness: 'claude-code',
  model: 'claude-fable-5-2',
};

let dashboard: IsolatedDashboard;
let scratch: string;
let planUsage: unknown;

test.beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'pan-6223-readout-'));
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/fixtures/plan-usage/generate.mjs'), scratch]);
  planUsage = JSON.parse(readFileSync(path.join(scratch, 'pooled.json'), 'utf8'));
  dashboard = await startIsolatedDashboard({
    env: { OVERDECK_PLAN_USAGE_FIXTURE: path.join(scratch, 'pooled.json') },
  });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** Pins the design language (ledger/broadsheet) and the light color mode, on the pan-6011 pattern. */
async function pinDesignLanguage(page: Page, language: 'broadsheet' | 'ledger'): Promise<void> {
  await page.addInitScript((lang) => {
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.designLanguage', lang);
  }, language);
  // reconcileFromServer (useDesignLanguage.ts) overwrites localStorage with
  // the server's ui.theme on mount, so both must agree on the language.
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json: { ...json, ui: { ...json.ui, theme: language } } });
  });
}

/** Seeds the snapshot cache EventRouter reads synchronously on mount, so planUsage renders with no WS bootstrap (pan-4523 pattern). */
async function seedPlanUsageCache(page: Page, data: unknown): Promise<void> {
  const entry = {
    data: { sequence: 1, timestamp: new Date().toISOString(), specialists: [], backendPanes: [], derivedIssueStates: [], issues: [], agents: [], planUsage: data },
    timestamp: new Date().toISOString(),
  };
  await page.addInitScript((e) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(e)), entry);
}

/** Routes the one conversation the popout needs, on the pan-6195 Test C pattern. */
async function routeConversation(page: Page): Promise<void> {
  await page.route('**/api/conversations/42', (route) => route.fulfill({ json: CONVERSATION }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/conv-readout/**', (route) => {
    const url = route.request().url();
    if (url.includes('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    return route.fulfill({ json: [] });
  });
  // A fresh context has no WS credential on the isolated server; close it so
  // the page never waits on a bootstrap that cannot succeed.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

/** True when `child`'s box lies inside `parent`'s box, within `tol` pixels on every edge. */
function liesWithin(child: { x: number; y: number; width: number; height: number }, parent: { x: number; y: number; width: number; height: number }, tol = 0.5): boolean {
  return (
    child.x >= parent.x - tol &&
    child.y >= parent.y - tol &&
    child.x + child.width <= parent.x + parent.width + tol &&
    child.y + child.height <= parent.y + parent.height + tol
  );
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const b = await locator.boundingBox();
  expect(b).not.toBeNull();
  return b!;
}

test.describe('PAN-6223 composer limits readout geometry', () => {
  for (const language of ['broadsheet', 'ledger'] as const) {
    test(`readout lines up with the Thinking picker under ${language}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1, colorScheme: 'light' });
      const page = await context.newPage();
      await pinDesignLanguage(page, language);
      await seedPlanUsageCache(page, planUsage);
      await routeConversation(page);
      await page.goto(`${dashboard.baseUrl}/popout/conversation/42`, { waitUntil: 'domcontentloaded' });

      const readout = page.getByTestId('limits-readout');
      await expect(readout).toBeVisible({ timeout: 30_000 });

      // Closed circular gauge, not the open-bottomed one (PAN-6223 WI-1).
      await expect(readout.locator('svg.lucide-circle-gauge')).toHaveCount(1);
      await expect(readout.locator('svg.lucide-gauge')).toHaveCount(0);

      const picker = page.getByTestId('effort-chip');
      await expect(picker).toBeVisible();
      // The readout's own wrapping <span> (LimitsReadout.tsx); its parent is
      // the composer toolbar row.
      const wrapper = readout.locator('xpath=..');
      const toolbar = wrapper.locator('xpath=..');

      const readoutBox = await box(readout);
      const pickerBox = await box(picker);
      const toolbarBox = await box(toolbar);

      expect(Math.abs(readoutBox.y - pickerBox.y), 'readout top vs. Thinking picker top').toBeLessThanOrEqual(0.5);
      expect(
        Math.abs(readoutBox.y + readoutBox.height - (pickerBox.y + pickerBox.height)),
        'readout bottom vs. Thinking picker bottom',
      ).toBeLessThanOrEqual(0.5);
      expect(readoutBox.y + readoutBox.height, 'readout bottom vs. toolbar row bottom').toBeLessThanOrEqual(toolbarBox.y + toolbarBox.height + 0.5);

      for (const child of await readout.locator('> *').all()) {
        const childBox = await box(child);
        expect(liesWithin(childBox, readoutBox), `child of limits-readout lies within its box: ${JSON.stringify(childBox)} vs ${JSON.stringify(readoutBox)}`).toBe(true);
      }

      if (SCREENSHOT_DIR) {
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, `after-${language}.png`),
          clip: { x: toolbarBox.x + toolbarBox.width - 300, y: toolbarBox.y, width: 300, height: toolbarBox.height },
        });
      }

      await closeContextQuietly(context);
    });
  }
});
