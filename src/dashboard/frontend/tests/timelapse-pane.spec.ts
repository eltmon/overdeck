/**
 * The codebase timelapse Stage tab (PAN-6669 WI-17) in a real browser.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). The project list and the
 * timelapse data are routed to fixed answers: project `alpha` ("Alpha") and a
 * small packed timelapse with two models, a merged-PR markers track linking
 * PAN-12 and a spend heat track. `/ws/rpc` is closed, so nothing live
 * replaces the routed state.
 *
 * Chromium runs WebGL2 through SwiftShader (the flags of the package's own
 * browser specs), so the player renders on GPU-less CI hosts.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Set PAN_6669_SCREENSHOTS=<dir> to also save 1280 px and 390 px screenshots.
 */
import path from 'node:path';
import { pack, type TimelapseData } from '@overdeck/timelapse';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.describe.configure({ mode: 'serial' });
test.use({ launchOptions: { args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } });

const SCREENSHOT_DIR = process.env.PAN_6669_SCREENSHOTS;
const DAY = 86_400;
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000;
const MODELS = ['claude-opus-5-5', 'gpt-5.6-sol'];

function fixtureData(): TimelapseData {
  const events: TimelapseData['events'] = [];
  const attributes: NonNullable<TimelapseData['attributes']> = {};
  for (let day = 0; day <= 10; day++) {
    for (const [i, model] of MODELS.entries()) {
      const commit = `c${day}-${i}`;
      events.push({ t: T0 + day * DAY, path: `src/${i === 0 ? 'core' : 'ui'}/file-${day}.ts`, action: 'A', author: i === 0 ? 'Ann' : 'Bo', commit });
      attributes[commit] = { agent: `agent-pan-${12 + i}`, model, harness: i === 0 ? 'claude-code' : 'codex', issue: `PAN-${12 + i}` };
    }
  }
  return {
    schemaVersion: 1,
    meta: { title: 'Alpha', refDate: T0 + 10 * DAY },
    events,
    attributes,
    tracks: [
      { id: 'prs', label: 'Merged PRs', kind: 'markers', points: [{ t: T0 + 5 * DAY, label: 'PAN-12: Add a thing (#34)', href: '/issues/PAN-12' }] },
      { id: 'spend', label: 'Daily spend', kind: 'heat', points: [{ t: T0 + 2 * DAY, value: 3, label: '$3.00' }, { t: T0 + 6 * DAY, value: 7, label: '$7.00' }] },
    ],
  };
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

async function openTimelapse(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('overdeck.ui.theme', 'dark');
    // Keep the side panels closed: at 390 px the activity feed overlays the Stage.
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
  });
  await page.route('**/api/registered-projects', (route) =>
    route.fulfill({ json: [{ key: 'alpha', name: 'Alpha', path: '/nonexistent/alpha' }] }),
  );
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/projects/alpha/timelapse', (route) =>
    route.fulfill({ json: { status: 'ready', headSha: 'f'.repeat(40), forkT: null, data: pack(fixtureData()) } }),
  );
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/command-deck/Alpha`, { waitUntil: 'domcontentloaded' });
  await page.locator('#pan-recovery-overlay').evaluate((el) => el.remove()).catch(() => {});
  await page.getByRole('button', { name: 'Open timelapse' }).click({ timeout: 30_000 });
  await expect(page.locator('[data-testid="timelapse-host"] canvas.tl-canvas')).toBeVisible({ timeout: 30_000 });
  return page;
}

test('renders the player, colors by model, follows the theme and opens a PR issue', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await openTimelapse(context);
    const host = page.getByTestId('timelapse-host');

    // D11 checkpoint: the dashboard background token converts to rgba().
    expect(await host.getAttribute('data-theme-background')).toMatch(/^rgba\(/);

    await page.getByLabel('Color by').selectOption('model');
    const legend = host.locator('ul.tl-legend li');
    await expect.poll(async () => (await legend.allTextContents()).join(' '), { timeout: 20_000 }).toContain(MODELS[0]);
    await expect.poll(async () => (await legend.allTextContents()).join(' '), { timeout: 20_000 }).toContain(MODELS[1]);

    if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'timelapse-1280.png') });

    // The PR tick sits halfway along the strip: its t is midway between the first and last events.
    const strip = host.locator('canvas.tl-strip');
    const box = await strip.boundingBox();
    if (!box) throw new Error('no track strip');
    await page.mouse.click(box.x + 6 + (box.width - 12) * 0.5 + 2, box.y + box.height / 2);
    await expect.poll(() => new URL(page.url()).searchParams.get('issue'), { timeout: 10_000 }).toBe('PAN-12');
  } finally {
    await closeContextQuietly(context);
  }
});

test('fits a 390 px viewport without horizontal overflow', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await openTimelapse(context);
    if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'timelapse-390.png') });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    await closeContextQuietly(context);
  }
});
