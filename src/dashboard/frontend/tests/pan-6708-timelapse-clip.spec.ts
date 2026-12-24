/**
 * Timelapse video clip export (PAN-6708 WI-5) in a real browser: Export →
 * Video clip… records the stubbed timelapse at 4× and downloads a file that
 * is an MP4 (`ftyp` at offset 4) or a WebM (EBML magic at offset 0) and that
 * a <video> element can load.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`). The
 * project list and the timelapse are routed to fixed answers, as in
 * timelapse-pane.spec.ts; `/ws/rpc` is closed. Chromium runs WebGL2 through
 * SwiftShader.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Set PAN_6708_SCREENSHOTS=<dir> to also save a screenshot of the dialog
 * while it records.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pack, type TimelapseData } from '@overdeck/timelapse';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { closeContextQuietly } from './fixtures/route-teardown.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);
test.use({ launchOptions: { args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } });

const SCREENSHOT_DIR = process.env.PAN_6708_SCREENSHOTS;
const DAY = 86_400;
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000;

/** Ten days of history, a few files a day in two directories. */
function fixtureData(): TimelapseData {
  const events: TimelapseData['events'] = [];
  for (let day = 0; day <= 10; day++) {
    for (let i = 0; i < 4; i++) {
      events.push({ t: T0 + day * DAY, path: `src/${i % 2 === 0 ? 'core' : 'ui'}/file-${day}-${i}.ts`, action: 'A', author: 'Ann', commit: `c${day}` });
    }
  }
  return { schemaVersion: 1, meta: { title: 'Alpha', refDate: T0 + 10 * DAY }, events };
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

test('Export → Video clip… downloads a clip that plays', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  try {
    const page = await openTimelapse(context);
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Video clip…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Save a video clip' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Speed').selectOption('4');

    const download = page.waitForEvent('download', { timeout: 60_000 });
    await dialog.getByRole('button', { name: 'Record', exact: true }).click();
    if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'clip-recording.png') }).catch(() => {});
    const file = await download;

    const name = file.suggestedFilename();
    expect(name).toMatch(/-timelapse-2026-11-01-to-2026-11-11\.(mp4|webm)$/);
    const filePath = await file.path();
    const bytes = await readFile(filePath);
    expect(bytes.length).toBeGreaterThan(1024);
    const isMp4 = bytes.subarray(4, 8).toString('latin1') === 'ftyp';
    const isWebm = bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    expect(isMp4 || isWebm).toBe(true);
    expect(name.endsWith(isMp4 ? '.mp4' : '.webm')).toBe(true);

    // The file plays: a muted <video> reaches loadeddata with a real width.
    const loaded = await page.evaluate(
      async ({ base64, type }) => {
        const binary = atob(base64);
        const data = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
        const video = document.createElement('video');
        video.muted = true;
        const result = new Promise<{ width: number; error: string | null }>((resolve) => {
          video.addEventListener('loadeddata', () => resolve({ width: video.videoWidth, error: null }), { once: true });
          video.addEventListener('error', () => resolve({ width: 0, error: video.error?.message ?? 'error' }), { once: true });
        });
        video.src = URL.createObjectURL(new Blob([data], { type }));
        document.body.appendChild(video);
        return result;
      },
      { base64: bytes.toString('base64'), type: isMp4 ? 'video/mp4' : 'video/webm' },
    );
    expect(loaded.error).toBeNull();
    expect(loaded.width).toBeGreaterThan(0);
  } finally {
    await closeContextQuietly(context);
  }
});
