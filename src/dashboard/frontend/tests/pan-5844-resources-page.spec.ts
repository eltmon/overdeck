/**
 * Resources page defect verification (PAN-5844 W7): the mono-ui font, the
 * "Resources" title, one row per agent, and the hidden empty forecast, all
 * observed end-to-end against a built, isolated dashboard.
 *
 * PAN-5929 extends this file: the page's headings and vitals values follow
 * the active theme's display font, and the body text follows its sans font,
 * under both Broadsheet and Ledger.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011) and in its own browser context, on
 * the pattern of `pan-5131-god-view-honesty.spec.ts`.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import type { ResourcesSnapshot } from '../src/types';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

// Resolved from the repo root, not cwd: `npx playwright test` runs from
// `src/dashboard/frontend`.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCREENSHOT_PATH = path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-5844', 'resources-page.png');
const THEME_SCREENSHOT_PATH = (theme: 'broadsheet' | 'ledger') =>
  path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-5929', `resources-${theme}.png`);

function buildSnapshot(): ResourcesSnapshot {
  const container = {
    id: 'c-api',
    name: 'feature-pan-99401-api',
    cpuPercent: 1,
    memoryUsage: 1,
    memoryLimit: 2,
    memoryPercent: 50,
    networkIn: 0,
    networkOut: 0,
    status: 'running' as const,
  };
  return {
    updatedAt: '2026-07-07T12:00:00.000Z',
    containers: [container],
    agents: [
      {
        id: 'w1:p1',
        issueId: 'PAN-99401',
        runtime: 'claude-code',
        model: 'claude-opus-5',
        status: 'running',
        startedAt: '2026-07-07T11:00:00.000Z',
        consecutiveFailures: 0,
        killCount: 0,
        resourceStats: {
          id: 'w1:p1',
          agentId: 'agent-pan-99401',
          issueId: 'PAN-99401',
          role: 'work',
          model: 'claude-opus-5',
          status: 'running',
          statusChip: { state: 'working', idleMinutes: 0, fanOut: false },
          rootPid: 100,
          processCount: 1,
          cpuPercent: 1,
          memoryBytes: 1024,
          burnUsdPerHour: 0,
          totalUsd: 0,
        },
      },
      {
        id: 'w1:p2',
        issueId: 'PAN-99402',
        runtime: 'claude-code',
        model: 'claude-opus-5',
        status: 'running',
        startedAt: '2026-07-07T11:00:00.000Z',
        consecutiveFailures: 0,
        killCount: 0,
        resourceStats: {
          id: 'w1:p2',
          agentId: 'agent-pan-99402',
          issueId: 'PAN-99402',
          role: 'work',
          model: 'claude-opus-5',
          status: 'running',
          statusChip: { state: 'working', idleMinutes: 0, fanOut: false },
          rootPid: 101,
          processCount: 1,
          cpuPercent: 1,
          memoryBytes: 1024,
          burnUsdPerHour: 0,
          totalUsd: 0,
        },
      },
    ],
    stacks: [
      {
        id: 'PAN-99401',
        issueId: 'PAN-99401',
        issueTitle: 'PAN-99401 stack',
        composeProject: 'feature-pan-99401',
        serviceCount: 1,
        services: [container],
        aggregates: { cpuPercent: 1, memoryBytes: 1024, diskBytes: 2 * 1024 ** 3 },
        state: null,
      },
    ],
    held: {
      issues: [
      {
        issueId: 'PAN-99401',
        title: null,
        liveAgents: [{
          paneId: 'w1:p1',
          agentId: 'agent-pan-99401',
          issueId: 'PAN-99401',
          role: 'work',
          state: 'working' as const,
          model: 'claude-opus-5',
          harness: 'claude-code',
          workspace: null,
          lastActivity: null,
          memoryBytes: 1024,
          conversation: null,
        }],
        finishedCount: 0,
        finishedMemoryBytes: 0,
        paneCount: 0,
        stack: null,
        flyMachine: null,
        workspacePath: null,
        remoteAgents: [],
        memoryBytes: 1024,
        usdPerHour: null,
      },
      {
        issueId: 'PAN-99402',
        title: null,
        liveAgents: [{
          paneId: 'w1:p2',
          agentId: 'agent-pan-99402',
          issueId: 'PAN-99402',
          role: 'work',
          state: 'working' as const,
          model: 'claude-opus-5',
          harness: 'claude-code',
          workspace: null,
          lastActivity: null,
          memoryBytes: 1024,
          conversation: null,
        }],
        finishedCount: 0,
        finishedMemoryBytes: 0,
        paneCount: 0,
        stack: null,
        flyMachine: null,
        workspacePath: null,
        remoteAgents: [],
        memoryBytes: 1024,
        usdPerHour: null,
      },
      ],
      conversations: [],
      finished: [],
      unmanagedPanes: [],
      liveAgentCount: 2,
    },
    forecast: { stacks: [], headroom: { freeRamBytes: 27 * 1024 ** 3, loadHeadroom: 40 } },
    hostVitals: {
      stale: false,
      cpu: { percent: 42, load: [1, 2, 3], spark: [10, 20, 30] },
      mem: { usedBytes: 6 * 1024 ** 3, availableBytes: 2 * 1024 ** 3, swapUsedBytes: 1, swapTotalBytes: 2 },
      disk: { usedBytes: 70, freeBytes: 30, reclaimableBytes: 0 },
      docker: { containers: 1, running: 1, stacks: 1, networks: 4, networkPool: { used: 4, total: 31 }, stale: false },
      agents: { live: 2, working: 2, blocked: 0, idle: 0, finished: 0, burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 0 },
    },
  };
}

async function installFixtures(page: Page, theme: 'broadsheet' | 'ledger' = 'broadsheet'): Promise<void> {
  // reconcileFromServer (hooks/useDesignLanguage.ts) overwrites localStorage
  // with the server's ui.theme, so both must agree on the theme under test.
  await page.addInitScript((t) => localStorage.setItem('overdeck.ui.designLanguage', t), theme);
  // Resources is gated behind the experimental-features flag, and a fresh
  // temp home starts with it off. Pass the real response through with it on.
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({
      response,
      json: { ...json, experimental: { ...json.experimental, experimentalFeatures: true }, ui: { ...json.ui, theme } },
    });
  });
  await page.route(/\/api\/resources(\?.*)?$/, (route) => route.fulfill({ json: buildSnapshot() }));
  await page.route(/\/api\/resources\/history\/24h$/, (route) => route.fulfill({
    json: { startedAt: new Date().toISOString(), cpu: [], mem: [], annotations: [] },
  }));
  await seedEmptySnapshot(page);
  // No live snapshot update should replace the fixed fixture mid-test.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function waitForHeading(page: Page): Promise<void> {
  const heading = page.getByRole('heading', { level: 1, name: 'Resources', exact: true });
  try {
    await heading.waitFor({ state: 'visible', timeout: 20_000 });
  } catch (err) {
    const settingsResponse = await page.request.get(`${page.url().replace(/\/resources.*/, '')}/api/settings`).catch(() => null);
    const settingsJson = settingsResponse ? await settingsResponse.json().catch(() => null) : null;
    console.error('[pan-5844-resources-page] "Resources" heading never appeared.');
    console.error('page.url():', page.url());
    console.error('/api/settings experimental:', JSON.stringify(settingsJson?.experimental));
    throw err;
  }
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-5844 Resources page defects', () => {
  test('renders the mono-ui font, the Resources title, one row per issue, and no empty forecast', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await installFixtures(page);
    await page.goto(`${dashboard.baseUrl}/resources`);

    await waitForHeading(page);

    expect(await page.getByText('Machine Room').count()).toBe(0);
    // PAN-5840: agents are listed once, under their issue row in Held by issue; no row is a pane id.
    const heldRegion = page.getByRole('region', { name: 'Held by issue' });
    expect(await heldRegion.getByRole('button', { name: 'PAN-99401', exact: true }).count()).toBe(1);
    expect(await heldRegion.getByRole('button', { name: 'PAN-99402', exact: true }).count()).toBe(1);
    expect(await page.getByText('w1:p1', { exact: true }).count()).toBe(0);
    expect(await page.getByText(/stopped stack/).count()).toBe(0);

    const heldHeader = heldRegion.getByRole('columnheader', { name: 'Issue' });
    const fontFamily = await heldHeader.evaluate((el) => getComputedStyle(el).fontFamily);
    expect(fontFamily.toLowerCase()).not.toContain('dm mono');

    const issueButton = heldRegion.getByRole('button', { name: 'PAN-99401', exact: true });
    const issueButtonFontFamily = await issueButton.evaluate((el) => getComputedStyle(el).fontFamily);
    expect(issueButtonFontFamily.toLowerCase()).toContain('mono');

    expect(await heldRegion.getByRole('button', { name: 'Pause', exact: true }).count()).toBe(0);

    mkdirSync(path.dirname(SCREENSHOT_PATH), { recursive: true });
    await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });

    await closeContextQuietly(context);
  });
});

async function firstFontFamily(page: Page, locator: ReturnType<Page['getByRole']>): Promise<string> {
  const raw = await locator.evaluate((el) => getComputedStyle(el).fontFamily);
  return raw.split(',')[0]!.trim().replace(/^['"]|['"]$/g, '');
}

const THEME_EXPECTATIONS = {
  broadsheet: { heading: 'Geist Variable', spawnGate: 'Geist Variable', heldHeader: 'Geist Variable', issueButton: 'SFMono-Regular' },
  ledger: { heading: 'Space Grotesk', spawnGate: 'Space Grotesk', heldHeader: 'DM Sans', issueButton: 'SF Mono' },
} as const;

test.describe('PAN-5929 Resources fonts follow the theme', () => {
  for (const theme of ['broadsheet', 'ledger'] as const) {
    test(`uses the ${theme} theme's fonts for headings, vitals and labels`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await installFixtures(page, theme);
      await page.goto(`${dashboard.baseUrl}/resources`);

      await waitForHeading(page);
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);

      const expected = THEME_EXPECTATIONS[theme];
      const heading = page.getByRole('heading', { level: 1, name: 'Resources' });
      expect(await firstFontFamily(page, heading)).toBe(expected.heading);

      const spawnGateValue = page.getByLabel('Spawn gate').getByText('OPEN', { exact: true });
      expect(await firstFontFamily(page, spawnGateValue)).toBe(expected.spawnGate);

      const heldRegion = page.getByRole('region', { name: 'Held by issue' });
      const heldHeader = heldRegion.getByRole('columnheader', { name: 'Issue' });
      expect(await firstFontFamily(page, heldHeader)).toBe(expected.heldHeader);

      const issueButton = heldRegion.getByRole('button', { name: 'PAN-99401', exact: true });
      expect(await firstFontFamily(page, issueButton)).toBe(expected.issueButton);

      const screenshotPath = THEME_SCREENSHOT_PATH(theme);
      mkdirSync(path.dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: true });

      await closeContextQuietly(context);
    });
  }
});
