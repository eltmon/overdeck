// playwright-ci: exclude records local measurements for PAN-7110
/**
 * PAN-7110 WI-1: record the conversation list's title widths and speed, so the
 * thread design can be checked against them (NFR-1, NFR-2).
 *
 * Run `npm run build` first: the isolated dashboard serves dist. Then:
 *
 *   PAN_7110_OUT=$PWD/../../../docs/design/pan-7110/baseline.json \
 *     npx playwright test tests/profiling/pan-7110-list-baseline.spec.ts
 *
 * Widths: the title element's clientWidth for each row kind at each left-column
 * width, and for a plain row on the phone list at 390 px. Titles are padded so
 * they always overflow, so a width is the room the row gives its title, not
 * the length of the text.
 *
 * Speed: with 300 conversations, CDP `Performance.getMetrics` deltas of
 * TaskDuration, LayoutDuration and ScriptDuration for (a) load to the first row
 * and (b) 40 scroll steps of 120 px. Each figure is the median of 5 runs, each
 * run in a fresh browser context. Groups are in their default open or closed
 * state.
 *
 * With PAN_7110_APPEND=1 and an existing output file, the run is added as one
 * more session: `speed.sessions` keeps every session's medians and task-time
 * ranges, and `speed.acrossSessions` gives the median, min and max of the
 * session medians. Record several sessions on a quiet machine, because one
 * session's spread can exceed NFR-2's 1.15x margin.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from '../fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from '../fixtures/snapshot-cache.js';
import { manyRows, threadRows, THREAD_PROJECT, type ConversationPayload } from '../fixtures/conversation-thread-rows.js';
import { pollStatusRoutes } from '../fixtures/page-status.js';

const DESKTOP_WIDTHS = [240, 264, 320, 420] as const;
const PHONE_WIDTH = 390;
const RUNS = 5;
const SCROLL_STEPS = 40;
const SCROLL_STEP_PX = 120;
const PAD = 'with every further detail that a long conversation title carries, so that it always overflows the room its row gives it';

/** Row kind → the fixture row it is measured on. */
const DESKTOP_KINDS = {
  plainRoot: 'guide',
  favoriteRoot: 'pol',
  projectMarkRoot: 'ask',
  successorDepth1: 'exp1',
  successorDepth2: 'exp2',
} as const;
const PHONE_KINDS = { plainRow: 'guide' } as const;

type Metrics = { TaskDuration: number; LayoutDuration: number; ScriptDuration: number };
type Durations = { taskMs: number; layoutMs: number; scriptMs: number };

const results: {
  widths?: Record<string, Record<string, number | null>>;
  widthChecks?: Record<string, boolean>;
  phoneWidths?: Record<string, Record<string, number | null>>;
  speed?: Record<string, unknown>;
} = {};

interface SpeedResult {
  loadToFirstRow: { median: Durations; runs: Durations[] };
  scrollSteps: { median: Durations; runs: Durations[] };
}
interface SpeedSession {
  recordedAt: string;
  load: Durations;
  scroll: Durations;
  loadTaskRange: [number, number];
  scrollTaskRange: [number, number];
}

function sessionOf(speed: SpeedResult, recordedAt: string): SpeedSession {
  const range = (runs: Durations[]): [number, number] => [Math.min(...runs.map((r) => r.taskMs)), Math.max(...runs.map((r) => r.taskMs))];
  return {
    recordedAt,
    load: speed.loadToFirstRow.median,
    scroll: speed.scrollSteps.median,
    loadTaskRange: range(speed.loadToFirstRow.runs),
    scrollTaskRange: range(speed.scrollSteps.runs),
  };
}

function acrossSessions(sessions: SpeedSession[]) {
  const stats = (values: number[]) => ({ median: median(values), min: Math.min(...values), max: Math.max(...values) });
  return {
    sessions: sessions.length,
    loadTaskMs: stats(sessions.map((s) => s.load.taskMs)),
    scrollTaskMs: stats(sessions.map((s) => s.scroll.taskMs)),
  };
}

let dashboard: IsolatedDashboard;
test.describe.configure({ mode: 'serial' });
test.setTimeout(600_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async ({}, testInfo) => {
  await dashboard?.stop();
  const out = process.env.PAN_7110_OUT ?? testInfo.outputPath('baseline.json');
  mkdirSync(dirname(out), { recursive: true });
  const speed = results.speed as SpeedResult | undefined;
  const previous = process.env.PAN_7110_APPEND === '1' && existsSync(out)
    ? (JSON.parse(readFileSync(out, 'utf8')) as { speed?: SpeedResult & { sessions?: SpeedSession[] } })
    : null;
  const sessions: SpeedSession[] = [
    ...(previous?.speed ? previous.speed.sessions ?? [sessionOf(previous.speed, 'earlier')] : []),
    ...(speed ? [sessionOf(speed, new Date().toISOString())] : []),
  ];
  writeFileSync(out, `${JSON.stringify({
    issue: 'PAN-7110',
    recordedAt: new Date().toISOString(),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    // WI-1 records the UI before the thread design; WI-14 sets PAN_7110_NOTE for the finished build.
    note: `${process.env.PAN_7110_NOTE ?? 'Measured on the UI before the thread design (PAN-7110 WI-1).'} Widths are clientWidth in CSS px of the title element; titles are padded so they overflow.`,
    widths: {
      look: 'default (Broadsheet), light mode, All projects view',
      rowKinds: DESKTOP_KINDS,
      byColumnWidth: results.widths ?? null,
      checks: results.widthChecks ?? null,
    },
    phone: { route: '/m?tab=conversations', rowKinds: PHONE_KINDS, byViewportWidth: results.phoneWidths ?? null },
    speed: speed ? { ...speed, sessions, acrossSessions: acrossSessions(sessions) } : null,
  }, null, 2)}\n`);
});

function padded(rows: ConversationPayload[]): ConversationPayload[] {
  return rows.map((row) => ({ ...row, title: `${String(row.title)} ${PAD}` }));
}

async function routeReads(page: Page, rows: ConversationPayload[]) {
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [THREAD_PROJECT] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: rows }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
}

async function desktopContext(browser: Browser, height: number): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 1440, height } });
  await context.addInitScript(() => {
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
    localStorage.setItem('overdeck.ui.leftColumnWidth', '264');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  });
  return context;
}

const rowLocator = (page: Page, name: string) => page.locator(`[data-conversation-name="${name}"]`);

/** The title element: the leaf span whose text is the row's whole title. */
async function titleWidth(page: Page, name: string, title: string): Promise<number | null> {
  const row = rowLocator(page, name);
  if (await row.count() === 0) return null;
  await row.scrollIntoViewIfNeeded();
  return row.evaluate((el, text) => {
    const span = [...el.querySelectorAll('span')].find((s) => s.children.length === 0 && s.textContent === text);
    return span ? span.clientWidth : null;
  }, title);
}

const nextFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}));

test('title widths at each left-column width', async ({ browser }) => {
  const rows = padded(threadRows());
  const titles = new Map(rows.map((row) => [String(row.name), String(row.title)]));
  const context = await desktopContext(browser, 1400);
  try {
    const page = await context.newPage();
    await routeReads(page, rows);
    await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
    await expect(rowLocator(page, 'exp0')).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    const disclosure = page.getByRole('button', { name: /^(Show|Hide) .* of Plan the export pipeline rework/ });
    if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
    await expect(rowLocator(page, 'exp2')).toBeVisible();

    const list = page.getByTestId('left-column-lists');
    const byWidth: Record<string, Record<string, number | null>> = {};
    for (const width of DESKTOP_WIDTHS) {
      await list.evaluate((el, w) => { el.style.width = `${w}px`; el.style.minWidth = `${w}px`; el.style.maxWidth = `${w}px`; }, width);
      await nextFrames(page);
      const measured: Record<string, number | null> = {
        columnWidth: await list.evaluate((el) => el.getBoundingClientRect().width),
      };
      for (const [kind, name] of Object.entries(DESKTOP_KINDS)) {
        measured[kind] = await titleWidth(page, name, titles.get(name)!);
      }
      byWidth[String(width)] = measured;
    }
    results.widths = byWidth;
    results.widthChecks = {
      projectMarkShown: await rowLocator(page, DESKTOP_KINDS.projectMarkRoot).locator('[data-mark]').count() > 0,
      favoriteIsFavorited: rows.find((row) => row.name === DESKTOP_KINDS.favoriteRoot)?.isFavorited === true,
    };
    for (const measured of Object.values(byWidth)) {
      for (const kind of Object.keys(DESKTOP_KINDS)) expect(measured[kind], kind).toBeGreaterThan(0);
    }
  } finally {
    await context.close();
  }
});

test('title width on the phone list at 390 px', async ({ browser }) => {
  const rows = padded(threadRows());
  const context = await browser.newContext({ viewport: { width: PHONE_WIDTH, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await context.addInitScript((key) => {
      sessionStorage.setItem('overdeck.logoSting.played', '1');
      localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify([key]));
    }, THREAD_PROJECT.key);
    const page = await context.newPage();
    await routeReads(page, rows);
    await page.goto(`${dashboard.baseUrl}/m?tab=conversations`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => document.fonts.ready);
    const measured: Record<string, number | null> = {};
    for (const [kind, name] of Object.entries(PHONE_KINDS)) {
      const title = String(rows.find((row) => row.name === name)!.title);
      const span = page.getByText(title, { exact: true });
      await expect(span).toBeVisible({ timeout: 30_000 });
      measured[kind] = await span.evaluate((el) => el.clientWidth);
      expect(measured[kind], kind).toBeGreaterThan(0);
    }
    results.phoneWidths = { [String(PHONE_WIDTH)]: measured };
  } finally {
    await context.close();
  }
});

function delta(before: Metrics, after: Metrics): Durations {
  const ms = (key: keyof Metrics) => Math.round((after[key] - before[key]) * 1000 * 100) / 100;
  return { taskMs: ms('TaskDuration'), layoutMs: ms('LayoutDuration'), scriptMs: ms('ScriptDuration') };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medians(runs: Durations[]): Durations {
  return {
    taskMs: median(runs.map((r) => r.taskMs)),
    layoutMs: median(runs.map((r) => r.layoutMs)),
    scriptMs: median(runs.map((r) => r.scriptMs)),
  };
}

test('list speed with 300 conversations at 264 px and 900 px height', async ({ browser }) => {
  const rows = manyRows(300);
  expect(rows).toHaveLength(300);
  const load: Durations[] = [];
  const scroll: Durations[] = [];
  const scrollProof: Array<{ scrolledPx: number; firstIndexBefore: number; firstIndexAfter: number }> = [];
  const counts: Array<{ mountedRows: number; listDomNodes: number; documentDomNodes: number; columnWidth: number }> = [];
  for (let run = 0; run < RUNS; run++) {
    const context = await desktopContext(browser, 900);
    try {
      const page = await context.newPage();
      await routeReads(page, rows);
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      const metrics = async (): Promise<Metrics> => {
        const { metrics: list } = await cdp.send('Performance.getMetrics');
        const value = (name: string) => list.find((m) => m.name === name)?.value ?? 0;
        return { TaskDuration: value('TaskDuration'), LayoutDuration: value('LayoutDuration'), ScriptDuration: value('ScriptDuration') };
      };
      // A same-origin page first, so the dashboard loads in the renderer the counters belong to.
      await page.goto(`${dashboard.baseUrl}/api/health`, { waitUntil: 'load' });
      const beforeLoad = await metrics();
      await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'commit' });
      await expect(page.locator('[data-component="conversation-list-rows"] [data-conversation-name]').first()).toBeVisible({ timeout: 30_000 });
      load.push(delta(beforeLoad, await metrics()));

      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(1000);
      const listRows = page.locator('[data-component="conversation-list-rows"]');
      counts.push(await listRows.evaluate((el) => ({
        mountedRows: el.querySelectorAll('[data-index]').length,
        listDomNodes: el.querySelectorAll('*').length,
        documentDomNodes: document.querySelectorAll('*').length,
        columnWidth: document.querySelector('[data-testid="left-column-lists"]')?.getBoundingClientRect().width ?? 0,
      })));

      const beforeScroll = await metrics();
      // The scroll parent as findScrollParent (src/lib/useVirtualList.ts) finds it: from the parent up.
      const moved = await listRows.evaluate(async (el, { steps, step }) => {
        let scroller: HTMLElement | null = el.parentElement;
        while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
        if (!scroller) throw new Error('no scroll parent');
        const firstIndex = () => Math.min(...[...el.querySelectorAll('[data-index]')].map((row) => Number(row.getAttribute('data-index'))));
        const startTop = scroller.scrollTop;
        const startIndex = firstIndex();
        const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        for (let i = 0; i < steps; i++) {
          scroller.scrollTop += step;
          await frame();
          await frame();
        }
        return { scrolledPx: scroller.scrollTop - startTop, firstIndexBefore: startIndex, firstIndexAfter: firstIndex() };
      }, { steps: SCROLL_STEPS, step: SCROLL_STEP_PX });
      scroll.push(delta(beforeScroll, await metrics()));
      expect(moved.scrolledPx).toBe(SCROLL_STEPS * SCROLL_STEP_PX);
      expect(moved.firstIndexAfter).toBeGreaterThan(moved.firstIndexBefore);
      scrollProof.push(moved);
    } finally {
      await context.close();
    }
  }
  results.speed = {
    conversations: rows.length,
    runs: RUNS,
    viewport: { width: 1440, height: 900 },
    scroll: { steps: SCROLL_STEPS, stepPx: SCROLL_STEP_PX },
    columnWidth: median(counts.map((c) => c.columnWidth)),
    loadToFirstRow: { median: medians(load), runs: load },
    scrollSteps: { median: medians(scroll), runs: scroll, proof: scrollProof },
    mountedRows: median(counts.map((c) => c.mountedRows)),
    listDomNodes: median(counts.map((c) => c.listDomNodes)),
    documentDomNodes: median(counts.map((c) => c.documentDomNodes)),
    counts,
  };
});
