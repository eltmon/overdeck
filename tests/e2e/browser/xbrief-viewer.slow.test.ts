/**
 * PAN-7200: the page of `npx @overdeck/xbrief` in isolated Chromium. The package is built once, and each
 * test serves its own plan with the real command.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/xbrief-viewer.slow.test.ts
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright';

const root = process.cwd();
const SMALL_PLAN = 'packages/xbrief/test/overdeck.xbrief.json';
const LIGHT = 'rgb(255, 255, 255)';
const DARK = 'rgb(19, 35, 48)';

let browser: Browser;
let folder: string;
const running: ChildProcess[] = [];
const contexts: BrowserContext[] = [];

beforeAll(async () => {
  await promisify(execFile)('bun', [join(root, 'packages/xbrief/build.mjs')], { cwd: root });
  folder = await mkdtemp(join(tmpdir(), 'xbrief-viewer-'));
  browser = await chromium.launch();
}, 120_000);

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
  await Promise.all(
    running.splice(0).map(async (child) => {
      if (child.exitCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }),
  );
});

afterAll(async () => {
  await browser?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});

/** Serves a copy of `plan` with the command and returns the page's address. */
async function serve(plan: string, mode: 'view' | 'edit' = 'view'): Promise<string> {
  const copy = join(folder, basename(plan));
  await copyFile(join(root, plan), copy);
  const child = spawn(process.execPath, [join(root, 'packages/xbrief/bin/xbrief.mjs'), mode, copy, '--no-open'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  running.push(child);
  return Promise.race([
    once(createInterface({ input: child.stdout! }), 'line').then(([line]) => String(line)),
    once(child, 'exit').then(() => {
      throw new Error('The xbrief command stopped before it printed its address.');
    }),
  ]);
}

async function open(url: string, options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, ...options });
  contexts.push(context);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(url);
  await page.locator('h1').first().waitFor();
  return page;
}

const background = (page: Page) => page.locator('#app').evaluate((el) => getComputedStyle(el).backgroundColor);

describe('the npx xBRIEF page (PAN-7200)', () => {
  it('opens dark on a dark system and follows a change without a reload', async () => {
    const page = await open(await serve(SMALL_PLAN), { colorScheme: 'dark' });
    expect(await background(page)).toBe(DARK);
    await page.evaluate(() => document.body.setAttribute('data-same-page', ''));

    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => background(page)).toBe(LIGHT);
    expect(await page.locator('body[data-same-page]').count()).toBe(1);
  }, 60_000);
});
