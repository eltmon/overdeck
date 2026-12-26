/**
 * PAN-6952 WI-3: the paused-input prompt (`BrowserPausedPrompt`) in isolated Chromium, proving what
 * Vitest's jsdom tests cannot: the card's real CSS layout at three stage sizes (FR-7), and the real
 * mouse, touch and keyboard event paths (FR-4, FR-8, FR-9, FR-10). Each case opens its own browser
 * context and plays a fake `/ws/browser` server: one `viewport`, one `control` for the scene, then one
 * JPEG frame; `takeControl` is answered with `control: { controller: 'you' }`. Screenshots go to
 * test-results/browser-paused-prompt/.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/browser-paused-prompt.slow.test.ts --maxWorkers=1
 */
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';

import { createViteCacheDir, harnessTailwindConfig, pdfjsAssetsAlias, removeViteCacheDir } from '../fixtures/vite-harness.js';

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
const fixtureEntry = join(projectRoot, 'tests/e2e/fixtures/browser-paused-prompt.ts');
const shotsDir = join(projectRoot, 'test-results/browser-paused-prompt');

let vite: ViteDevServer;
let viteCacheDir: string | undefined;
let browser: Browser;
let baseUrl: string;

const renderPoll = { timeout: 20_000, interval: 100 };

interface Stage {
  readonly width: number;
  readonly height: number;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type Controller = 'unclaimed' | 'another-viewer' | 'agent';
type SentInput = Record<string, unknown>;

const EPS = 0.5;

/** `inner` lies within `outer`, with a small allowance for sub-pixel rounding. */
function within(outer: Box, inner: Box): boolean {
  return (
    inner.x >= outer.x - EPS &&
    inner.y >= outer.y - EPS &&
    inner.x + inner.width <= outer.x + outer.width + EPS &&
    inner.y + inner.height <= outer.y + outer.height + EPS
  );
}

function pointInside(box: Box, point: { readonly x: number; readonly y: number }): boolean {
  return point.x >= box.x - EPS && point.x <= box.x + box.width + EPS && point.y >= box.y - EPS && point.y <= box.y + box.height + EPS;
}

/** A JPEG of a blank page sized exactly to `stage`, so the canvas paints with no letterbox. */
async function blankJpeg(stage: Stage): Promise<Buffer> {
  const context = await browser.newContext({ viewport: stage });
  const page = await context.newPage();
  const shot = await page.screenshot({ type: 'jpeg' });
  await context.close();
  return shot;
}

/** Plays the fake `/ws/browser` server on `page`: must be called before `page.goto`. */
async function serveBrowserStream(page: Page, stage: Stage, controller: Controller, frame: Buffer): Promise<{ sent: SentInput[] }> {
  const sent: SentInput[] = [];
  await page.route('**/api/dashboard/session*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ csrfToken: 'test' }) }),
  );
  await page.routeWebSocket(/\/ws\/browser\?/, (ws) => {
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      const parsed = JSON.parse(message) as SentInput;
      if (parsed.type === 'ack') return;
      sent.push(parsed);
      if (parsed.type === 'takeControl') {
        ws.send(JSON.stringify({ type: 'control', canOperate: true, controller: 'you', agent: null, generation: 2, dialog: null }));
      }
    });
    ws.send(JSON.stringify({ type: 'viewport', width: stage.width, height: stage.height }));
    ws.send(JSON.stringify({ type: 'control', canOperate: true, controller, agent: null, generation: 1, dialog: null }));
    ws.send(frame);
  });
  return { sent };
}

/** Opens `/paused-harness` at `stage`'s size as the page's own viewport, so the stage box fills it exactly. */
async function openHarness(
  stage: Stage,
  controller: Controller,
  mode: 'light' | 'dark' = 'light',
  options: { readonly hasTouch?: boolean } = {},
): Promise<{ page: Page; sent: SentInput[] }> {
  const context = await browser.newContext({ viewport: stage, hasTouch: options.hasTouch });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`[harness] ${error.message}`));
  const frame = await blankJpeg(stage);
  const { sent } = await serveBrowserStream(page, stage, controller, frame);
  await page.goto(`${baseUrl}/paused-harness?width=${stage.width}&height=${stage.height}&mode=${mode}`);
  // The view drops clicks until its first frame is painted; an unpainted canvas is already 300 px
  // wide, so `width > 0` would prove nothing. The JPEG is a screenshot of exactly `stage`, at the
  // default device pixel ratio of 1, so its decoded bitmap width equals `stage.width`.
  await expect.poll(() => page.locator('#stage-box canvas').evaluate((el) => (el as HTMLCanvasElement).width), renderPoll).toBe(stage.width);
  return { page, sent };
}

async function activeAriaLabel(page: Page): Promise<string | null> {
  return page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);
}

async function activeText(page: Page): Promise<string | null> {
  return page.evaluate(() => document.activeElement?.textContent ?? null);
}

beforeAll(async () => {
  viteCacheDir = await createViteCacheDir(projectRoot, 'browser-paused-prompt');
  const paths = [frontendRoot, projectRoot];
  const { createServer } = (await import(require.resolve('vite', { paths }))) as { createServer: (options: Record<string, unknown>) => Promise<ViteDevServer> };
  const { default: react } = (await import(require.resolve('@vitejs/plugin-react', { paths }))) as { default: () => unknown };
  const { default: tailwindcss } = (await import(require.resolve('tailwindcss', { paths }))) as { default: (options: { config: string }) => unknown };
  const { default: autoprefixer } = (await import(require.resolve('autoprefixer', { paths }))) as { default: () => unknown };
  vite = await createServer({
    root: frontendRoot,
    configFile: false,
    plugins: [
      react(),
      {
        name: 'browser-paused-prompt-harness',
        configureServer(server: ViteDevServer) {
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith('/paused-harness')) return next();
            const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/@fs${fixtureEntry}"></script></body></html>`;
            void server.transformIndexHtml(req.url, html).then((page) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(page);
            });
          });
        },
      },
    ],
    css: { postcss: { plugins: [tailwindcss({ config: harnessTailwindConfig }), autoprefixer()] } },
    cacheDir: viteCacheDir,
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
  const stage: Stage = { width: 800, height: 600 };
  const warmFrame = await blankJpeg(stage);
  const context = await browser.newContext({ viewport: stage });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(`[harness] ${error.message}`));
  await serveBrowserStream(page, stage, 'unclaimed', warmFrame);
  const warmUrl = `${baseUrl}/paused-harness?width=${stage.width}&height=${stage.height}`;
  const deadline = Date.now() + 60_000;
  try {
    await page.goto(warmUrl, { timeout: 60_000 });
    await page.locator('#stage-box').waitFor({ timeout: Math.max(1, deadline - Date.now()) });
  } catch (error) {
    throw new Error(`The paused-prompt harness did not render ${warmUrl} within 60 s. ${String(error)}`);
  }
  await context.close();
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await removeViteCacheDir(viteCacheDir);
}, 30_000);

describe('browser paused-input prompt (PAN-6952 WI-3)', () => {
  it('keeps the prompt inside a narrow stage', async () => {
    const sizes: Stage[] = [
      { width: 240, height: 600 },
      { width: 526, height: 755 },
      { width: 240, height: 128 },
    ];
    for (const mode of ['light', 'dark'] as const) {
      for (const stage of sizes) {
        const label = `${stage.width}x${stage.height} ${mode}`;
        const { page } = await openHarness(stage, 'unclaimed', mode);
        const stageBox = (await page.locator('#stage-box').boundingBox())!;
        const corners = [
          { x: stageBox.x + 8, y: stageBox.y + 8 },
          { x: stageBox.x + stageBox.width - 8, y: stageBox.y + 8 },
          { x: stageBox.x + 8, y: stageBox.y + stageBox.height - 8 },
          { x: stageBox.x + stageBox.width - 8, y: stageBox.y + stageBox.height - 8 },
        ];
        for (const [index, point] of corners.entries()) {
          await page.mouse.click(point.x, point.y);
          const card = page.locator('[data-browser-paused]');
          await expect.poll(() => card.count(), renderPoll).toBe(1);
          const cardBox = (await card.boundingBox())!;
          const buttonBox = (await card.getByRole('button', { name: 'Take control' }).boundingBox())!;
          expect(within(stageBox, cardBox), `${label} corner ${index}: card inside stage`).toBe(true);
          expect(within(stageBox, buttonBox), `${label} corner ${index}: Take control inside stage`).toBe(true);
          expect(pointInside(cardBox, point), `${label} corner ${index}: card does not cover the click`).toBe(false);
          if (index === corners.length - 1) await page.screenshot({ path: join(shotsDir, `broadsheet-${mode}-${stage.width}x${stage.height}.png`) });
        }
        await page.context().close();
      }
    }
  }, 120_000);

  it('mouse: the ignored click is never sent, and the next click acts once', async () => {
    const stage: Stage = { width: 800, height: 600 };
    const { page, sent } = await openHarness(stage, 'unclaimed');
    const center = { x: stage.width / 2, y: stage.height / 2 };

    await page.mouse.click(center.x, center.y);
    const card = page.locator('[data-browser-paused]');
    await expect.poll(() => card.count(), renderPoll).toBe(1);
    await card.getByRole('button', { name: 'Take control' }).click();
    await expect.poll(() => card.count(), renderPoll).toBe(0);

    await page.mouse.click(center.x, center.y);
    // Moving the mouse into position before the click also fires a 'move'; only down/up are counted.
    await expect.poll(() => sent.filter((m) => m.type === 'mouse' && m.action === 'up').length, renderPoll).toBe(1);

    expect(sent.filter((m) => m.type === 'takeControl')).toHaveLength(1);
    const takeControlIndex = sent.findIndex((m) => m.type === 'takeControl');
    expect(sent.slice(0, takeControlIndex).some((m) => m.type === 'mouse')).toBe(false);
    const after = sent.slice(takeControlIndex + 1).filter((m) => m.type === 'mouse' && (m.action === 'down' || m.action === 'up'));
    expect(after.map((m) => m.action)).toEqual(['down', 'up']);
    await page.context().close();
  }, 60_000);

  it('touch: the same with taps', async () => {
    const stage: Stage = { width: 800, height: 600 };
    const { page, sent } = await openHarness(stage, 'unclaimed', 'light', { hasTouch: true });
    const center = { x: stage.width / 2, y: stage.height / 2 };

    await page.touchscreen.tap(center.x, center.y);
    const card = page.locator('[data-browser-paused]');
    await expect.poll(() => card.count(), renderPoll).toBe(1);
    await card.getByRole('button', { name: 'Take control' }).tap();
    await expect.poll(() => card.count(), renderPoll).toBe(0);
    expect(await activeAriaLabel(page)).not.toBe('Browser page');

    await page.touchscreen.tap(center.x, center.y);
    // A tap also sends a 'probe' and a synthesized 'move'; only down/up are counted.
    await expect.poll(() => sent.filter((m) => m.type === 'mouse' && m.action === 'up').length, renderPoll).toBe(1);

    expect(sent.filter((m) => m.type === 'takeControl')).toHaveLength(1);
    const takeControlIndex = sent.findIndex((m) => m.type === 'takeControl');
    expect(sent.slice(0, takeControlIndex).some((m) => m.type === 'mouse')).toBe(false);
    const after = sent.slice(takeControlIndex + 1).filter((m) => m.type === 'mouse' && (m.action === 'down' || m.action === 'up'));
    expect(after.map((m) => m.action)).toEqual(['down', 'up']);
    await page.context().close();
  }, 60_000);

  it('keyboard: Tab, Enter, Tab, Enter', async () => {
    const stage: Stage = { width: 800, height: 600 };
    const { page, sent } = await openHarness(stage, 'unclaimed');

    await page.keyboard.press('Tab');
    await expect.poll(() => activeAriaLabel(page), renderPoll).toBe('Browser page');

    await page.keyboard.press('Enter');
    const card = page.locator('[data-browser-paused]');
    await expect.poll(() => card.count(), renderPoll).toBe(1);

    await page.keyboard.press('Tab');
    await expect.poll(() => activeText(page), renderPoll).toBe('Take control');

    await page.keyboard.down('Enter');
    await expect.poll(() => activeAriaLabel(page), renderPoll).toBe('Browser page');
    // The OS auto-repeats a held key; the repeat and the eventual keyup must send nothing.
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.keyboard.press('a');

    await expect.poll(() => sent.filter((m) => m.type === 'key').length, renderPoll).toBe(2);
    expect(sent.filter((m) => m.type === 'takeControl')).toHaveLength(1);
    const keys = sent.filter((m) => m.type === 'key');
    expect(keys.map((m) => ({ action: m.action, key: m.key }))).toEqual([
      { action: 'down', key: 'a' },
      { action: 'up', key: 'a' },
    ]);
    await page.context().close();
  }, 60_000);
});
