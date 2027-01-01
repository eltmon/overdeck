/**
 * PAN-6977: the project Home fits every window and pane width, and the side
 * panels always leave it room. Vitest applies no layout, so the widths are
 * proven here:
 *
 * - a matrix of seven window widths × left column open or collapsed × no right
 *   panel, the Activity feed or the work dock (42 cells);
 * - a pane sweep from 240 to 1300 px with the worst-case title and Needs you row;
 * - the overlay work dock in a 375 px window;
 * - the membership banner's pane with a saved 85% split.
 *
 * Set HOME_SCREENSHOT_DIR to save one PNG per matrix cell. Runs against an
 * isolated dashboard; `npm run build` first.
 */
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, openSeededHome } from './fixtures/project-home.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint by 15 px.
test.use({ viewport: { width: 1440, height: 900 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

/** Widest first: the dock closes once it stops fitting (D-4) and a wider window does not reopen it. */
const WIDTHS = [2560, 1920, 1440, 1280, 1024, 768, 375] as const;
const LONG_TITLE = 't2o-structured-editor';
const SCREENSHOT_DIR = process.env.HOME_SCREENSHOT_DIR;

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(installTitleBreakCheck);
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/** Replace the title's text in the DOM with a long project name (PAN-6898 clones a tool the same way). */
async function useLongTitle(page: Page): Promise<void> {
  await page.evaluate(({ selector, title }) => {
    const text = document.querySelector(selector)!.querySelector('header h2 > span')!;
    text.textContent = title;
  }, { selector: HOME, title: LONG_TITLE });
}

type TitleBreakCheck = (title: HTMLElement) => string[];
type PageWindow = Window & { titleBreakProblems: TitleBreakCheck };

/**
 * Installs window.titleBreakProblems in the page: without data-break-anywhere every break of the title follows a
 * space or a hyphen; with it, the title would need a third line without it.
 */
function installTitleBreakCheck(): void {
  (window as PageWindow).titleBreakProblems = (title) => {
    const text = title.firstChild;
    if (!text || text.nodeType !== Node.TEXT_NODE) return ['the title has no text node'];
    const value = text.textContent ?? '';
    if (title.hasAttribute('data-break-anywhere')) {
      title.removeAttribute('data-break-anywhere');
      const fitsAtWords = title.scrollHeight <= title.clientHeight + 1;
      title.setAttribute('data-break-anywhere', '');
      return fitsAtWords ? [`the title "${value}" breaks inside a word though two lines fit at its spaces and hyphens`] : [];
    }
    const range = document.createRange();
    let top: number | null = null;
    const found: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const rect = range.getClientRects()[0];
      if (!rect) continue;
      if (top !== null && rect.top > top + 1 && !/[\s-]/.test(value[i - 1] ?? '')) found.push(`the title breaks inside a word: "${value.slice(0, i)} / ${value.slice(i)}"`);
      top = rect.top;
    }
    return found;
  };
}

interface CellArgs {
  selector: string;
  right: 'none' | 'feed' | 'dock';
  /** The narrowest window with room for the dock's 240 px and the pane's 400 px beside the left side. */
  dockFrom: number;
}

/** One read of every matrix rule (PRD WI-10 checks 1–8); returns the problems found. */
function cellProblems({ selector, right, dockFrom }: CellArgs): string[] {
  const found: string[] = [];
  const win = window.innerWidth;
  const shown = (el: Element | null): el is HTMLElement => !!el && el.getClientRects().length > 0;
  const box = (el: Element) => el.getBoundingClientRect();
  const home = document.querySelector<HTMLElement>(selector);
  if (!shown(home)) return ['Home is not shown'];

  // 1. The page keeps 480 px in windows 900 px and wider.
  const main = document.querySelector('main');
  if (win >= 900 && main && box(main).width < 479.5) found.push(`<main> is ${box(main).width} px wide`);

  // The right panel the cell asks for is there.
  const feed = document.querySelector('[data-testid="right-column"]');
  if (right === 'feed' && !shown(feed)) found.push('the Activity feed is not shown');
  const dock = document.querySelector<HTMLElement>('[data-testid="work-dock"]');
  if (right === 'dock' && win >= dockFrom && !shown(dock)) found.push('the work dock is not shown');

  // 2. An inline dock leaves Home 400 px; at 375 px no dock shows.
  if (dock && getComputedStyle(dock).position !== 'absolute' && box(home).width < 399.5) {
    found.push(`an inline dock leaves Home ${box(home).width} px`);
  }
  if (win <= 375 && shown(dock)) found.push('a dock shows in a 375 px window');

  // 3. Home has no sideways scroll.
  if (home.scrollWidth > home.clientWidth) found.push(`Home scrolls sideways by ${home.scrollWidth - home.clientWidth} px`);

  // 4. The title is not cut, and breaks inside a word only when breaking at spaces and hyphens needs a third line.
  const title = home.querySelector<HTMLElement>('header h2 > span');
  if (!title) found.push('no title text');
  else {
    if (title.scrollHeight > title.clientHeight + 1 || title.scrollWidth > title.clientWidth + 1) found.push(`the title is cut (${title.clientWidth} px)`);
    found.push(...(window as PageWindow).titleBreakProblems(title));
  }

  // 5. The crumb ends before the search box; at 768 px and wider it shows in full.
  // Low-cost mode is on by default (PAN-1589), so its pill stays; any other exception chip would make the crumb's room depend on timing.
  for (const chip of document.querySelectorAll('[data-testid="topbar-exception-chips"] > *')) {
    if (chip.getAttribute('data-testid') !== 'low-cost-mode-pill' && chip.getBoundingClientRect().width > 0) found.push(`an exception chip shows: "${chip.textContent}"`);
  }
  const crumb = document.querySelector('[data-testid="topbar-crumb"]');
  const search = document.querySelector('[data-testid="topbar-search"]');
  if (win >= 768 && !shown(crumb)) found.push('the crumb is hidden');
  if (shown(crumb) && search && box(crumb).right > box(search).left + 0.5) found.push('the crumb runs under the search box');
  if (win >= 768 && shown(crumb)) {
    for (const span of crumb.querySelectorAll<HTMLElement>('span:not([aria-hidden])')) {
      // Strict: a 1 px shortfall already draws an ellipsis.
      if (span.scrollWidth > span.clientWidth) found.push(`the crumb's "${span.textContent}" is cut`);
    }
  }

  // 6. Every Needs you button and Pipeline heading link lies inside its card; each link is one line tall.
  const inside = (el: Element, card: Element) => box(el).left >= box(card).left - 0.5 && box(el).right <= box(card).right + 0.5;
  const oneLine = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size === 1;
  };
  for (const row of home.querySelectorAll('[data-testid="needs-you-row"]')) {
    // The action is the last button; the number and the title are buttons too (PAN-8027).
    const button = [...row.querySelectorAll('button')].at(-1);
    if (!button || !inside(button, row.parentElement!) || button.scrollWidth > button.clientWidth + 1) {
      found.push(`the Needs you button "${button?.textContent}" is cut`);
    }
  }
  const pipeline = home.querySelector('section[aria-label="Pipeline"]');
  if (!pipeline) found.push('no Pipeline section');
  // The heading row is the section's first child; its only buttons are the links.
  for (const link of pipeline?.firstElementChild?.querySelectorAll('button') ?? []) {
    if (!inside(link, pipeline!)) found.push(`the Pipeline link "${link.textContent}" ends outside its section`);
    if (!oneLine(link)) found.push(`the Pipeline link "${link.textContent}" wraps`);
  }

  // 7. No fact's number line is wider than its fact.
  for (const fact of home.querySelectorAll<HTMLElement>('[data-fact]')) {
    const line = fact.firstElementChild!;
    if (box(line).right > box(fact).right + 0.5) found.push(`the ${fact.dataset.fact} number line is wider than its fact`);
  }

  // 9. Nothing in the top bar passes the window's right edge.
  for (const el of document.querySelectorAll('[data-testid="topbar"] *')) {
    if (shown(el) && box(el).right > win + 0.5) found.push(`<${el.tagName.toLowerCase()}> in the top bar passes the right edge`);
  }

  // 8. The tab counter reads "1 tab".
  const counter = document.querySelector('button[aria-label$=", list all tabs"]');
  if (counter?.textContent?.trim() !== '1 tab') found.push(`the tab counter reads "${counter?.textContent?.trim()}"`);
  return found;
}

for (const left of ['open', 'collapsed'] as const) {
  for (const right of ['none', 'feed', 'dock'] as const) {
    test(`Home fits at every window width (left ${left}, ${right})`, async ({ page }) => {
      await openSeededHome(page, dashboard.baseUrl, {
        theme: 'light',
        leftColumn: left,
        activityFeed: right === 'feed' ? 'open' : 'closed',
        dock: right === 'dock' ? 'open' : undefined,
        needsYou: true,
      });
      await expect(page.locator(HOME).getByTestId('needs-you-row')).toHaveCount(1);
      await useLongTitle(page);
      // The open left side is 52 + 350 px (PAN-7480); below 900 px it is a drawer, but a closed dock stays closed.
      const dockFrom = left === 'open' ? 402 + 640 : 768;
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => page.evaluate(cellProblems, { selector: HOME, right, dockFrom }), { message: `${left}-${right}-${width}` }).toEqual([]);
        if (SCREENSHOT_DIR) await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${left}-${right}-${width}.png`) });
      }
    });
  }
}

test('Home fits every pane width from 240 to 1300 px with the worst-case title and Needs you row', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', needsYou: true });
  await expect(page.locator(HOME).getByTestId('needs-you-row')).toHaveCount(1);
  await useLongTitle(page);
  const problems = await page.evaluate(async (selector) => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const home = document.querySelector<HTMLElement>(selector)!;
    const box = (el: Element) => el.getBoundingClientRect();
    const row = home.querySelector<HTMLElement>('[data-testid="needs-you-row"]')!;
    const card = row.parentElement!;
    const button = [...row.querySelectorAll('button')].at(-1)!;
    // The seeded row is an issue row, whose button reads "Open": put the longest action and a Link beside it.
    // Children: id, title, tag, ask, action.
    row.children[3]!.textContent =
      'Choose whether the release waits for the phone build or ships the desktop build on its own today';
    button.textContent = 'Open Flywheel';
    const link = document.createElement('a');
    link.href = '#';
    link.className = 'truncate text-[12px] text-muted-foreground';
    link.textContent = 'Link';
    button.before(link);

    const title = home.querySelector<HTMLElement>('header h2 > span')!;
    const pipeline = home.querySelector('section[aria-label="Pipeline"]')!;
    const facts = home.querySelector('[role="group"][aria-label="Project facts"]')!;
    const band = home.querySelector('header')!;
    const needsYou = home.querySelector('section[aria-label="Needs you"]')!;
    const inside = (el: Element, outer: Element) => box(el).left >= box(outer).left - 0.5 && box(el).right <= box(outer).right + 0.5;
    const oneLine = (el: Element) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size === 1;
    };

    const found: string[] = [];
    for (let width = 240; width <= 1300; width += 20) {
      home.style.width = `${width}px`;
      // Two frames, so the title's ResizeObserver has measured the new width.
      await frame();
      await frame();
      // From 240 px: the Needs you button (rule 6) and the facts' number lines (rule 7).
      if (!inside(button, card) || button.scrollWidth > button.clientWidth + 1) found.push(`${width}: "Open Flywheel" is cut`);
      for (const fact of home.querySelectorAll<HTMLElement>('[data-fact]')) {
        if (box(fact.firstElementChild!).right > box(fact).right + 0.5) found.push(`${width}: the ${fact.dataset.fact} number line is wider than its fact`);
      }
      if (width === 460) {
        const last = facts.lastElementChild!;
        if (Math.abs(box(last).width - box(facts).width) > 1) found.push(`460: the fifth fact is ${box(last).width} of ${box(facts).width} px`);
      }
      const space = box(needsYou).top - box(band).bottom;
      if (width === 600 && Math.abs(space - 26) > 0.5) found.push(`600: the space above Needs you is ${space} px`);
      if (width < 300) continue;
      // From 300 px: rules 3, 4 and 6 in full.
      if (home.scrollWidth > home.clientWidth) found.push(`${width}: Home scrolls sideways by ${home.scrollWidth - home.clientWidth} px`);
      if (title.scrollHeight > title.clientHeight + 1 || title.scrollWidth > title.clientWidth + 1) found.push(`${width}: the title is cut`);
      for (const problem of (window as PageWindow).titleBreakProblems(title)) found.push(`${width}: ${problem}`);
      if (!inside(link, card)) found.push(`${width}: the Needs you Link ends outside its card`);
      for (const heading of pipeline.firstElementChild!.querySelectorAll('button')) {
        if (!inside(heading, pipeline)) found.push(`${width}: the Pipeline link "${heading.textContent}" ends outside its section`);
        if (!oneLine(heading)) found.push(`${width}: the Pipeline link "${heading.textContent}" wraps`);
      }
    }
    return found;
  }, HOME);
  expect(problems).toEqual([]);
});

test('nothing in the top bar passes the right edge of a 360 px window, with the low-cost pill showing', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });
  await expect(page.getByTestId('low-cost-mode-pill')).toBeVisible();
  await page.setViewportSize({ width: 360, height: 780 });
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('[data-testid="topbar"] *')]
    .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().right > window.innerWidth + 0.5)
    .map((el) => `<${el.tagName.toLowerCase()} ${el.getAttribute('data-testid') ?? ''}>`))).toEqual([]);
});

test('Files in a 375 px window opens the dock over the page, and the scrim closes it', async ({ page }) => {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light' });
  await page.setViewportSize({ width: 375, height: 900 });
  await page.locator(HOME).getByRole('toolbar', { name: 'Project tools' }).getByRole('button', { name: 'Files' }).click();
  const dock = page.getByTestId('work-dock');
  await expect(dock).toBeVisible();
  await expect.poll(() => dock.evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
  const hide = await dock.getByRole('button', { name: 'Hide panel' }).boundingBox();
  expect(hide).not.toBeNull();
  expect(hide!.x).toBeGreaterThanOrEqual(0);
  expect(hide!.x + hide!.width).toBeLessThanOrEqual(375);
  await page.getByTestId('work-dock-scrim').click({ position: { x: 10, y: 300 } });
  await expect(dock).toHaveCount(0);
});

test('the membership banner gets room with a saved 85% split', async ({ page }) => {
  await page.setViewportSize({ width: 1707, height: 814 });
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', leftColumn: 'open', membership: 'error', listsSplit: 85 });
  const lower = page.getByTestId('left-column-lower');
  const banner = lower.locator('[data-membership-alert]');
  await expect(banner).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => {
    const pane = document.querySelector('[data-testid="left-column-lower"]')!.getBoundingClientRect();
    const lists = document.querySelector('[data-testid="left-column-lists"]')!.getBoundingClientRect();
    const alert = document.querySelector('[data-testid="left-column-lower"] [data-membership-alert]')!.getBoundingClientRect();
    const found: string[] = [];
    if (pane.height < Math.min(190, 0.65 * lists.height) - 1) found.push(`the banner's pane is ${pane.height} of ${lists.height} px`);
    if (alert.width > pane.width + 0.5) found.push(`the banner is ${alert.width} px in a ${pane.width} px pane`);
    return found;
  })).toEqual([]);
});
