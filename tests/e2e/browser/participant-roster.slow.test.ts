/**
 * PAN-4971 WI-3: the viewer header's participant roster (`factory-roster.tsx`) in isolated Chromium,
 * at 390x844 and 1440x900, in Broadsheet light and dark. Renders
 * `tests/e2e/fixtures/participant-roster.ts` (the real `SharedConversationView` header), checks the
 * trigger's accessible name and avatar overflow, the unclipped "has control" text, the one-row header
 * at 1440px, the keyboard-opened dialog's 20 rows and viewport bounds, Tab reaching the `Participants`
 * list and End scrolling it, the 39-character login's truncation, the broken-avatar initials fallback,
 * and Escape returning focus to the trigger. Writes 6 screenshots to
 * test-results/participant-roster/<theme>-<mode>-<width>-<scene>.png.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/participant-roster.slow.test.ts
 */
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';

import { createViteCacheDir, harnessTailwindConfig, pdfjsAssetsAlias, removeViteCacheDir } from '../fixtures/vite-harness.js';

// Kept in sync with fixtures/participant-roster.ts's LONG_LOGIN: never import that fixture module
// here, since the browser loads it through Vite and it is not meant to run under plain Node.
const LONG_LOGIN = 'abcdefghijklmnopqrstuvwxyz0123456789abc';

type ViteDevServer = {
  listen: () => Promise<void> | void;
  close: () => Promise<void> | void;
  transformIndexHtml: (url: string, html: string) => Promise<string>;
  middlewares: { use: (handler: (req: { url?: string }, res: { setHeader: (k: string, v: string) => void; end: (body: string) => void }, next: () => void) => void) => void };
  httpServer?: { address: () => AddressInfo | string | null };
};

const require = createRequire(import.meta.url);
const projectRoot = process.cwd();
const frontendRoot = join(projectRoot, 'src/dashboard/frontend');
const fixtureEntry = join(projectRoot, 'tests/e2e/fixtures/participant-roster.ts');
const shotsDir = join(projectRoot, 'test-results/participant-roster');

type Scene = 'full' | 'empty';
const SCOPES = [
  { theme: 'broadsheet', mode: 'light' },
  { theme: 'broadsheet', mode: 'dark' },
] as const;

let vite: ViteDevServer;
let viteCacheDir: string | undefined;
let browser: Browser;
let baseUrl: string;

async function openScene(scene: Scene, theme: string, mode: string, viewport: { width: number; height: number }): Promise<Page> {
  // Isolated context: own profile, no shared session with any other agent's browser.
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`[harness] ${error.message}`));
  await page.goto(`${baseUrl}/roster-harness?scene=${scene}&theme=${theme}&mode=${mode}`);
  await page.getByTestId('participant-roster-trigger').waitFor({ timeout: 15_000 });
  return page;
}

async function assertFullScene(page: Page, label: string, screenshotPath: string, checkOneRow: boolean): Promise<void> {
  const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(noOverflow, `${label}: no horizontal overflow`).toBe(true);

  const trigger = page.getByTestId('participant-roster-trigger');
  expect(await trigger.isVisible(), label).toBe(true);
  expect(await trigger.getAttribute('aria-label'), label).toBe('Show everyone in the room (20)');

  const controlSpan = page.locator('header').getByText(/has control$/);
  const clipped = await controlSpan.evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(clipped, `${label}: "has control" is unclipped`).toBe(false);

  if (checkOneRow) {
    const headerBox = await page.locator('header').boundingBox();
    expect(headerBox, label).toBeTruthy();
    expect(headerBox!.height, `${label}: header is one row`).toBeLessThanOrEqual(48);
  }

  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'People in the room' });
  expect(await dialog.isVisible(), label).toBe(true);
  expect(await dialog.locator('li').count(), label).toBe(20);
  expect(await dialog.getByText('@waiting-bob').count(), label).toBe(0);

  const ownerRow = dialog.locator('li', { hasText: '@owner' });
  expect(await ownerRow.textContent(), `${label}: @owner marked host`).toContain('host');
  const controllerRow = dialog.locator('li', { hasText: `@${LONG_LOGIN}` });
  expect(await controllerRow.textContent(), `${label}: long login marked controller`).toContain('controller');

  await page.keyboard.press('Tab');
  const focusedLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  expect(focusedLabel, `${label}: Tab reaches the Participants list`).toBe('Participants');

  const scrollBefore = await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.scrollTop : -1));
  await page.keyboard.press('End');
  const scrollAfter = await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.scrollTop : -1));
  expect(scrollAfter, `${label}: End scrolls the list`).toBeGreaterThan(scrollBefore);

  const dialogBox = await dialog.boundingBox();
  expect(dialogBox, label).toBeTruthy();
  const innerWidth = await page.evaluate(() => window.innerWidth);
  expect(dialogBox!.x, `${label}: dialog does not overflow left`).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.x + dialogBox!.width, `${label}: dialog does not overflow right`).toBeLessThanOrEqual(innerWidth);

  const longLoginTruncated = await controllerRow.locator('.truncate').first().evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(longLoginTruncated, `${label}: the long login is truncated`).toBe(true);

  // The broken avatar's <img> fetches http://127.0.0.1:9/missing.png; the connection attempt is
  // async, so wait for the onerror fallback instead of racing it.
  const brokenAvatarInitials = dialog.getByTestId('roster-initials');
  await brokenAvatarInitials.waitFor({ timeout: 15_000 });
  expect(await brokenAvatarInitials.count(), `${label}: the broken avatar shows initials`).toBe(1);

  await page.screenshot({ path: screenshotPath });

  await page.keyboard.press('Escape');
  expect(await dialog.isHidden(), `${label}: Escape closes the dialog`).toBe(true);
  const activeTestId = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
  expect(activeTestId, `${label}: Escape restores focus to the trigger`).toBe('participant-roster-trigger');
}

async function assertEmptyScene(page: Page, label: string, screenshotPath: string): Promise<void> {
  const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(noOverflow, `${label}: no horizontal overflow`).toBe(true);
  expect(await page.getByText('0 watching').isVisible(), label).toBe(true);
  const trigger = page.getByTestId('participant-roster-trigger');
  expect(await trigger.getAttribute('aria-label'), label).toBe('Show everyone in the room (1)');
  await page.screenshot({ path: screenshotPath });
}

beforeAll(async () => {
  const paths = [frontendRoot, projectRoot];
  viteCacheDir = await createViteCacheDir(projectRoot, 'participant-roster');
  const { createServer } = await import(require.resolve('vite', { paths })) as { createServer: (options: Record<string, unknown>) => Promise<ViteDevServer> };
  const { default: react } = await import(require.resolve('@vitejs/plugin-react', { paths })) as { default: () => unknown };
  // The harness config's content globs are absolute: the frontend's are cwd-relative (PAN-6532).
  const { default: tailwindcss } = await import(require.resolve('tailwindcss', { paths })) as { default: (options: { config: string }) => unknown };
  const { default: autoprefixer } = await import(require.resolve('autoprefixer', { paths })) as { default: () => unknown };
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    plugins: [react(), {
      name: 'participant-roster-harness',
      // Runs before Vite's own middlewares, so the SPA fallback never serves the app instead.
      configureServer(server: ViteDevServer) {
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith('/roster-harness')) return next();
          const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/@fs${fixtureEntry}"></script></body></html>`;
          void server.transformIndexHtml(req.url, html).then((page) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(page);
          });
        });
      },
    }],
    css: { postcss: { plugins: [tailwindcss({ config: harnessTailwindConfig }), autoprefixer()] } },
    cacheDir: viteCacheDir,
    // The fixture lives outside the frontend; keep one copy of each shared package.
    resolve: {
      dedupe: ['react', 'react-dom', '@tanstack/react-query', 'lucide-react', 'zustand', 'sonner'],
      alias: [pdfjsAssetsAlias((specifier) => require.resolve(specifier, { paths }))],
    },
    server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [projectRoot] } },
    logLevel: 'error',
  });
  await vite.listen();
  baseUrl = `http://127.0.0.1:${(vite.httpServer?.address() as AddressInfo).port}`;
  browser = await chromium.launch();
  await mkdir(shotsDir, { recursive: true });
}, 60_000);

// Warm up in its own hook, so the setup above cannot use up this hook's budget.
beforeAll(async () => {
  // The first load waits for Vite's dependency optimization and Tailwind's first build, about 7 s
  // locally. A load past 60 s means something is scanning far more than the frontend (PAN-6532),
  // so fail with that instead of eating the shard's time.
  const warm = await browser.newContext();
  const page = await warm.newPage();
  page.on('pageerror', (error) => console.error(`[harness] ${error.message}`));
  const warmUrl = `${baseUrl}/roster-harness?scene=empty`;
  // One 60 s budget for both waits; the hook allows 90 s, so the error below always fires first.
  const deadline = Date.now() + 60_000;
  try {
    await page.goto(warmUrl, { timeout: 60_000 });
    await page.getByTestId('participant-roster-trigger').waitFor({ timeout: Math.max(1, deadline - Date.now()) });
  } catch (error) {
    throw new Error(`The roster harness did not render ${warmUrl} within 60 s. Check that Tailwind loads tests/e2e/fixtures/tailwind.config.js (PAN-6532). ${String(error)}`);
  }
  await warm.close();
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await removeViteCacheDir(viteCacheDir);
}, 30_000);

describe('participant roster (PAN-4971 WI-3)', () => {
  for (const scope of SCOPES) {
    it(`${scope.theme} ${scope.mode}: overflow, truncation and keyboard behavior`, async () => {
      const fullNarrow = await openScene('full', scope.theme, scope.mode, { width: 390, height: 844 });
      await assertFullScene(
        fullNarrow,
        `${scope.theme}-${scope.mode}-390-full`,
        join(shotsDir, `${scope.theme}-${scope.mode}-390-full.png`),
        false,
      );
      await fullNarrow.context().close();

      const fullWide = await openScene('full', scope.theme, scope.mode, { width: 1440, height: 900 });
      await assertFullScene(
        fullWide,
        `${scope.theme}-${scope.mode}-1440-full`,
        join(shotsDir, `${scope.theme}-${scope.mode}-1440-full.png`),
        true,
      );
      await fullWide.context().close();

      const empty = await openScene('empty', scope.theme, scope.mode, { width: 390, height: 844 });
      await assertEmptyScene(
        empty,
        `${scope.theme}-${scope.mode}-390-empty`,
        join(shotsDir, `${scope.theme}-${scope.mode}-390-empty.png`),
      );
      await empty.context().close();
    }, 120_000);
  }
});
