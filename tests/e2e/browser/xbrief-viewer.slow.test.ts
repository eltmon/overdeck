/**
 * PAN-7200: the page of `npx @overdeck/xbrief` in isolated Chromium. The package is built once, and each
 * test serves its own plan with the real command.
 *
 * With XBRIEF_SCREENSHOTS=<folder> the map tests also write the pictures of docs/design/pan-7200/.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/xbrief-viewer.slow.test.ts
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from 'playwright';

const root = process.cwd();
const SMALL_PLAN = 'packages/xbrief/test/overdeck.xbrief.json';
const PLANS = '.pan/specs';
const SCREENSHOTS = process.env['XBRIEF_SCREENSHOTS'];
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

/** The plan of an issue in this repository. */
async function planOf(issue: string): Promise<string> {
  const name = (await readdir(join(root, PLANS))).find((file) => file.includes(`-${issue}-`));
  if (!name) throw new Error(`No plan of ${issue} in ${PLANS}.`);
  return join(PLANS, name);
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
const click = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).first().click();

/** Colors change with a short transition. One that a new page cancels has ended too. */
const settled = (page: Page) =>
  page.evaluate(async () => {
    const transitions = document.getAnimations().filter((animation) => animation instanceof CSSTransition);
    await Promise.allSettled(transitions.map((transition) => transition.finished));
  });

async function openMap(page: Page): Promise<void> {
  await click(page, /^Dependency map/);
  await page.locator('.graph [data-node-id]').first().waitFor();
}

/**
 * Every visible text of the page, or of its open dialog, with less than 4.5:1 contrast. The background is
 * what the ancestors' background colors give together; for SVG text it is the rectangle of its group.
 */
function lowContrast(): { checked: number; problems: string[] } {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  type Color = [number, number, number, number];
  const parsed = new Map<string, Color>();
  // The canvas reads every CSS color syntax, also the color(srgb …) that color-mix() computes to.
  const parse = (css: string): Color => {
    let color = parsed.get(css);
    if (!color) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
      color = [red!, green!, blue!, alpha! / 255];
      parsed.set(css, color);
    }
    return color;
  };
  const over = (top: Color, below: Color): Color => {
    const mix = (i: 0 | 1 | 2) => top[i] * top[3] + below[i] * (1 - top[3]);
    return [mix(0), mix(1), mix(2), 1];
  };
  const backgroundOf = (start: Element): Color => {
    const layers: Color[] = [];
    for (let el: Element | null = start; el; el = el.parentElement) {
      const svg = el instanceof SVGElement;
      const rect = svg ? el.querySelector(':scope > rect') : null;
      if (svg && !rect) continue;
      const color = parse(rect ? getComputedStyle(rect).fill : getComputedStyle(el).backgroundColor);
      layers.push(color);
      if (color[3] === 1) break;
    }
    return layers.reduceRight<Color>((below, layer) => over(layer, below), [255, 255, 255, 1]);
  };
  const luminance = ([red, green, blue]: Color): number => {
    const [r, g, b] = [red, green, blue].map((value) => {
      const c = value / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };

  const scope = document.querySelector('dialog[open]') ?? document.querySelector('#app')!;
  const texts = new Map<Element, string>();
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent!.trim();
    const parent = walker.currentNode.parentElement!;
    if (text && !parent.matches('style, title, option, textarea')) texts.set(parent, text);
  }
  for (const field of scope.querySelectorAll<HTMLInputElement>('input:not([hidden]), textarea, select')) {
    if (field.value) texts.set(field, field.value);
  }
  let checked = 0;
  const problems: string[] = [];
  for (const [el, text] of texts) {
    if (el.closest(':disabled') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const style = getComputedStyle(el);
    const below = backgroundOf(el);
    const css = el instanceof SVGElement ? style.fill : style.color;
    const [light, dark] = [luminance(over(parse(css), below)), luminance(below)].sort((a, b) => b - a);
    const ratio = (light! + 0.05) / (dark! + 0.05);
    checked += 1;
    if (ratio < 4.5) {
      const under = below.slice(0, 3).map(Math.round).join(', ');
      problems.push(`"${text.slice(0, 60)}": ${css} on rgb(${under}) is ${ratio.toFixed(2)}:1`);
    }
  }
  return { checked, problems };
}

/** The scroll state of the map's box and the size on screen of the map's smallest text. */
function mapFacts() {
  const graph = document.querySelector<HTMLElement>('.graph')!;
  const svg = graph.querySelector<SVGSVGElement>('[data-component="dag-renderer"] svg');
  const svgScale = svg ? svg.getBoundingClientRect().width / svg.viewBox.baseVal.width : 1;
  const zoom = Number(graph.querySelector<HTMLElement>('.diagram')!.style.zoom || 1);
  const sizes = [...graph.querySelectorAll('svg text, .node strong, .node span')].map((el) => parseFloat(getComputedStyle(el).fontSize));
  return {
    scrollsAcross: graph.scrollWidth > graph.clientWidth,
    scrollsDown: graph.scrollHeight > graph.clientHeight,
    smallestText: Math.min(...sizes) * svgScale * zoom,
  };
}

/** Where each `blocks` link starts and ends: the bottom of its first box and the top of the box that waits. */
const linkEnds = (page: Page) =>
  page.locator('.graph [data-edge]').evaluateAll((links) =>
    links.map((link) => {
      const [from, to] = link.getAttribute('data-edge')!.split('->');
      const box = (id: string) => document.querySelector(`[data-node-id="${id}"]`)!.getBoundingClientRect();
      return { bottom: box(from!).bottom, top: box(to!).top };
    }),
  );

describe('the npx xBRIEF page (PAN-7200)', () => {
  it('opens dark on a dark system and follows a change without a reload', async () => {
    const page = await open(await serve(SMALL_PLAN), { colorScheme: 'dark' });
    expect(await background(page)).toBe(DARK);
    await page.evaluate(() => document.body.setAttribute('data-same-page', ''));

    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => background(page)).toBe(LIGHT);
    expect(await page.locator('body[data-same-page]').count()).toBe(1);
  }, 60_000);

  it('keeps the mint focus ring on its header', async () => {
    for (const colorScheme of ['light', 'dark'] as const) {
      const page = await open(await serve(SMALL_PLAN), { colorScheme });
      await page.keyboard.press('Tab');
      const button = page.locator('header :focus-visible');
      await button.waitFor();
      expect(await button.evaluate((el) => getComputedStyle(el).outlineColor), colorScheme).toBe('rgb(151, 237, 211)');
    }
  }, 60_000);

  for (const colorScheme of ['light', 'dark'] as const) {
    it(`has readable text on every page and in the dialogs, ${colorScheme}`, async () => {
      const page = await open(await serve(await planOf('PAN-7160'), 'edit'), { colorScheme });
      const check = async (where: string, atLeast: number) => {
        await page.evaluate(() => document.querySelectorAll('details').forEach((el) => (el.open = true)));
        await settled(page);
        const { checked, problems } = await page.evaluate(lowContrast);
        expect(problems, where).toEqual([]);
        expect(checked, where).toBeGreaterThan(atLeast);
      };
      await check('an item', 50);
      await click(page, /^Plan overview/);
      await check('the overview', 50);
      await click(page, /^Decisions/);
      await check('the decisions', 50);
      await openMap(page);
      await check('the map, top to bottom', 70);
      await click(page, 'Left to right');
      await check('the map, left to right', 70);

      await page.locator('nav .item').first().click();
      await click(page, 'Edit item');
      await check('the edit dialog', 10);
      await page.getByLabel('Id', { exact: true }).fill('another-id');
      await page.locator('dialog .impact').waitFor();
      await check('the edit dialog with broken links', 10);
      await click(page, 'Preview diff');
      await check('the preview of a change', 5);
      await click(page, 'Back to edit');
      await page.getByLabel('Id', { exact: true }).fill('extract-uploads');
      await page.getByLabel('Title', { exact: true }).first().fill('A new title');
      await click(page, 'Apply changes');
      await check('an item with edits', 50);
      await click(page, 'Review & save');
      await check('the review dialog', 5);
      expect(await page.locator('dialog .del').count()).toBe(1);
    }, 60_000);
  }

  it('lays the map out from top to bottom and keeps a change of direction after a reload', async () => {
    const page = await open(await serve(await planOf('PAN-7160')));
    await openMap(page);
    const links = await linkEnds(page);
    expect(links).toHaveLength(13);
    for (const { bottom, top } of links) expect(bottom).toBeLessThan(top);

    await click(page, 'Left to right');
    await page.locator('[data-component="dag-renderer"]').waitFor();
    await page.reload();
    await openMap(page);
    expect(await page.getByRole('button', { name: 'Left to right' }).getAttribute('aria-pressed')).toBe('true');
    expect(await page.locator('[data-component="dag-renderer"]').count()).toBe(1);
  }, 60_000);

  it('fits a small map whole, and never shows a large one with text below 11 px', async () => {
    const small = await open(await serve(SMALL_PLAN));
    await openMap(small);
    expect(await small.evaluate(mapFacts)).toMatchObject({ scrollsAcross: false, scrollsDown: false });

    const medium = await open(await serve(await planOf('PAN-7160')));
    await openMap(medium);
    expect(await medium.evaluate(mapFacts)).toMatchObject({ scrollsAcross: false });

    const large = await open(await serve(await planOf('PAN-6944')));
    await openMap(large);
    expect(await large.locator('.graph [data-node-id]').count()).toBe(56);
    const down = await large.evaluate(mapFacts);
    expect(down).toMatchObject({ scrollsAcross: false, scrollsDown: true });
    expect(down.smallestText).toBeGreaterThanOrEqual(10.99);
    await click(large, 'Left to right');
    await large.locator('[data-component="dag-renderer"]').waitFor();
    const right = await large.evaluate(mapFacts);
    expect(right.scrollsAcross).toBe(true);
    expect(right.smallestText).toBeGreaterThanOrEqual(10.99);
  }, 60_000);

  it('fills the free height with the map', async () => {
    const page = await open(await serve(await planOf('PAN-7160')));
    await openMap(page);
    for (const height of [700, 1100]) {
      await page.setViewportSize({ width: 1440, height });
      const gap = () => page.locator('.graph').evaluate((el) => innerHeight - el.getBoundingClientRect().bottom);
      await expect.poll(gap).toBeLessThanOrEqual(80);
      expect(await gap()).toBeGreaterThanOrEqual(0);
    }
  }, 60_000);

  it('has no button for its own window', async () => {
    const page = await open(await serve(SMALL_PLAN));
    expect(await page.getByRole('button', { name: 'Open file' }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Open in its own window' }).count()).toBe(0);
  }, 60_000);

  if (SCREENSHOTS) {
    it('writes the pictures of the map', async () => {
      const url = await serve(await planOf('PAN-7160'));
      for (const colorScheme of ['light', 'dark'] as const) {
        const page = await open(url, { colorScheme });
        await openMap(page);
        for (const [direction, name] of [['Top to bottom', 'down'], ['Left to right', 'right']] as const) {
          await click(page, direction);
          await page.mouse.move(0, 0);
          await page.evaluate(() => document.fonts.ready);
          await settled(page);
          await page.screenshot({ path: join(SCREENSHOTS, `map-${name}-${colorScheme}.png`) });
        }
      }
    }, 60_000);
  }
});
