/**
 * PAN-7516: the labels of a conversation row (another computer, vault copy,
 * "continued on", schedule, lane badge) fit their meta line at every width,
 * in a built dashboard. Run `npm run build` first: the isolated dashboard
 * serves dist. `/ws/rpc` is closed and the reads are routed.
 *
 * `PAN_7516_PICTURES=before|after` also writes the pictures of
 * docs/screenshots/pan-7516.
 */
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { threadRows, THREAD_PROJECT, type ConversationPayload } from './fixtures/conversation-thread-rows.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { setLook, startLookDashboard } from './fixtures/theme-pages.js';

const PICTURES = process.env.PAN_7516_PICTURES;
const THEMES = ['blueprint', 'broadsheet', 'ledger'] as const;
const LOOKS = THEMES.flatMap((theme) => [false, true].map((dark) => ({ theme, dark, name: `${theme} ${dark ? 'dark' : 'light'}` })));
const WIDTHS = [200, 240, 264, 300, 350, 420, 480];
const KINDS = ['offline', 'online', 'vault', 'continued', 'schedule', 'lane'];
const TOLERANCE = 0.5;

const LINKED_OFFLINE = ['mac', 'codex', 'descender', 'long'].map((key) => `@env-laptop/${key}`);
const WITH_NOTE = [...LINKED_OFFLINE, 'noted'];
const WITHOUT_NOTE = ['@env-laptop/online', 'vault-copy', 'continued-on', 'scheduled', 'lane-badge', 'plain'];

/** One row per label, plus a row without a label and a row with a note and no label. */
function labelRows(): ConversationPayload[] {
  const base = new Map(threadRows().map((row) => [String(row.name), row]));
  const offline = base.get('@env-laptop/off')!;
  const root = base.get('guide')!;
  const bare = { ...root, totalCost: undefined, totalTokens: undefined, changeTotals: undefined };
  const linked = (key: string, machineLabel: string, extra: ConversationPayload = {}) => ({
    ...offline, name: `@env-laptop/${key}`, remoteName: key, title: `On another computer: ${key}`, machineLabel, ...extra,
  });
  const own = (name: string, template: ConversationPayload, extra: ConversationPayload = {}) => ({
    ...template, name, title: `This row: ${name}`, ...extra,
  });
  return [
    linked('mac', 'Edwards-MacBook-Air'),
    linked('codex', 'Edwards-MacBook-Air', { harness: 'codex', model: 'gpt-6.3-astra' }),
    linked('descender', 'gypsy-jpq'),
    linked('long', 'Edwards-Very-Long-Named-Development-MacBook-1', { model: null }),
    linked('online', 'Edwards-MacBook-Air.local', { machineState: 'online' }),
    own('vault-copy', bare, { origin: 'vault', vaultOwnerLabel: 'Edwards-MacBook-Air' }),
    own('continued-on', bare, { vaultContinuity: { kind: 'continued-elsewhere', vaultId: 'vault-1', ownerLabel: 'Edwards-MacBook-Air' } }),
    own('scheduled', bare, { scheduleCount: 1, nextScheduledRunAt: new Date(Date.now() + 26 * 3_600_000).toISOString() }),
    own('lane-badge', bare, { laneKey: 'large-csv-export', laneRole: 'builder', laneIteration: 1, laneReport: { seq: 1, at: new Date().toISOString(), status: 'done' } }),
    own('plain', root),
    own('noted', root, { forkFallbackReason: 'handoff-request-failed' }),
  ].map((row, i) => ({ ...row, id: 100 + i }));
}

let dashboard: IsolatedDashboard;
test.setTimeout(240_000);
test.beforeAll(async () => { dashboard = await startLookDashboard('blueprint'); });
test.afterAll(async () => { await dashboard?.stop(); });

async function routeReads(page: Page) {
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await pollStatusRoutes(page);
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [THREAD_PROJECT] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  const rows = labelRows();
  await page.route('**/api/conversations', (route) => route.fulfill({ json: rows }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
}

const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

const firstRow = (page: Page) => page.locator('[data-component="conversation-list-rows"] [data-conversation-name]').first();

async function gotoDeck(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  });
  await routeReads(page);
  await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
}

/** A color read just after a look change must not be one frame of a transition. */
async function ready(page: Page) {
  await expect(firstRow(page)).toBeVisible({ timeout: 30_000 });
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await page.evaluate(() => document.fonts.ready);
}

async function openDesktop(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await gotoDeck(page);
  await ready(page);
}

async function setColumn(page: Page, width: number) {
  await page.getByTestId('left-column-lists').evaluate((el, w) => {
    el.style.width = `${w}px`; el.style.minWidth = `${w}px`; el.style.maxWidth = `${w}px`;
  }, width);
  await settle(page);
}

/** Every label of the meta lines, and every row's height and note position, read in one frame. */
function readList() {
  const selector = ['linked-machine-chip', 'vault-owner-badge', 'vault-continuity-badge', 'schedule-badge', 'lane-badge']
    .map((id) => `[data-testid="${id}"]`).join(',');
  const rows = [...document.querySelectorAll<HTMLElement>('[data-component="conversation-list-rows"] [data-conversation-name], [data-conversation-name][data-row-kind]')];
  const labels = rows.flatMap((row) => {
    const meta = row.querySelector<HTMLElement>('[data-testid="conversation-meta-line"]');
    if (!meta) return [];
    const items = meta.firstElementChild as HTMLElement;
    const line = items.getBoundingClientRect();
    return [...items.querySelectorAll<HTMLElement>(selector)].map((label) => {
      const id = label.dataset.testid!;
      const kind = id === 'linked-machine-chip' ? (label.title.endsWith('which is offline') ? 'offline' : 'online')
        : id === 'vault-owner-badge' ? 'vault' : id === 'vault-continuity-badge' ? 'continued' : id === 'schedule-badge' ? 'schedule' : 'lane';
      const box = label.getBoundingClientRect();
      const text = label.querySelector<HTMLElement>(':scope > span') ?? label;
      const icon = label.querySelector('svg');
      const style = getComputedStyle(label);
      return {
        row: row.dataset.conversationName!,
        kind,
        dropped: box.top >= line.bottom - 0.5,
        // How far the label leaves its line, per side; positive is outside.
        outside: { left: line.left - box.left, top: line.top - box.top, right: box.right - line.right, bottom: box.bottom - line.bottom },
        textCutVertically: text.scrollHeight > text.clientHeight,
        truncated: text.scrollWidth > text.clientWidth,
        textOverflow: getComputedStyle(text).textOverflow,
        iconWidth: icon ? icon.getBoundingClientRect().width : null,
        borderWidths: [style.borderLeftWidth, style.borderRightWidth],
        borderColor: style.borderTopColor,
        background: style.backgroundColor,
      };
    });
  });
  const heights = Object.fromEntries(rows.map((row) => {
    const meta = row.querySelector('[data-testid="conversation-meta-line"]');
    const note = row.querySelector('[data-note]');
    return [row.dataset.conversationName!, {
      height: row.getBoundingClientRect().height,
      noteGap: meta && note ? note.getBoundingClientRect().top - meta.getBoundingClientRect().bottom : null,
    }];
  }));
  return {
    theme: document.documentElement.dataset.theme,
    dark: document.documentElement.classList.contains('dark'),
    labels,
    heights,
  };
}

/** The server's theme is applied again after the page loads, so set the look until the read carries it. */
async function readInLook(page: Page, theme: string, dark: boolean) {
  let read!: ReturnType<typeof readList>;
  await expect(async () => {
    await setLook(page, theme, dark);
    await settle(page);
    read = await page.evaluate(readList);
    expect({ theme: read.theme, dark: read.dark }).toEqual({ theme, dark });
  }).toPass({ timeout: 10_000 });
  return read;
}

/** What is wrong with the labels of one read; a dropped label is whole by being gone. */
function problems(labels: ReturnType<typeof readList>['labels']): string[] {
  return labels.flatMap((label) => {
    const at = `${label.row} (${label.kind})`;
    if (label.dropped) return label.kind === 'offline' || label.kind === 'online' ? [`${at}: dropped from a linked row`] : [];
    const found = Object.entries(label.outside).filter(([, by]) => by > TOLERANCE).map(([side, by]) => `${at}: ${by.toFixed(1)}px outside at the ${side}`);
    if (label.textCutVertically) found.push(`${at}: text cut at the top or bottom`);
    if (label.truncated && label.textOverflow !== 'ellipsis') found.push(`${at}: text cut without an ellipsis`);
    if (label.iconWidth !== null && Math.abs(label.iconWidth - 10) > TOLERANCE) found.push(`${at}: icon is ${label.iconWidth}px wide`);
    if (label.borderWidths.some((width) => width !== '1px')) found.push(`${at}: side borders ${label.borderWidths.join(' and ')}`);
    return found;
  });
}

test('every label is whole or dropped, in the three themes, at 200 to 480 px', async ({ page }) => {
  await openDesktop(page);
  for (const look of LOOKS) {
    for (const width of WIDTHS) {
      await setColumn(page, width);
      const { labels } = await readInLook(page, look.theme, look.dark);
      const at = `${look.name} at ${width} px`;
      expect(labels.map((label) => label.row).sort(), `every labelled row is read, ${at}`).toHaveLength(9);
      expect.soft(problems(labels), at).toEqual([]);
      if (width === 200) {
        expect.soft(labels.find((label) => label.row === '@env-laptop/mac')?.truncated, `the long name is shortened, ${at}`).toBe(true);
      }
      if (width === 480) {
        expect([...new Set(labels.filter((label) => !label.dropped).map((label) => label.kind))].sort(), at).toEqual([...KINDS].sort());
      }
    }
    const online = (await readInLook(page, look.theme, look.dark)).labels.find((label) => label.kind === 'online')!;
    expect.soft(online.borderColor, `online label border, ${look.name}`).toBe('rgba(0, 0, 0, 0)');
    expect.soft(online.background, `online label tint, ${look.name}`).not.toBe('rgba(0, 0, 0, 0)');
  }
});

function expectHeights(heights: ReturnType<typeof readList>['heights'], plain: number, noted: number, at: string) {
  for (const [names, height] of [[WITHOUT_NOTE, plain], [WITH_NOTE, noted]] as const) {
    for (const name of names) expect.soft(Math.abs(heights[name]!.height - height), `${name} is ${heights[name]!.height}px high, ${at}`).toBeLessThanOrEqual(TOLERANCE);
  }
  for (const name of WITH_NOTE) expect.soft(Math.abs(heights[name]!.noteGap!), `${name} note follows the meta line, ${at}`).toBeLessThanOrEqual(TOLERANCE);
}

test('rows keep their height and the note keeps its distance', async ({ page }) => {
  await openDesktop(page);
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      await setColumn(page, width);
      expectHeights((await readInLook(page, theme, false)).heights, 43, 58, `${theme} at ${width} px`);
    }
  }
});

test('at 200 % zoom the labels in the drawer are whole', async ({ browser }) => {
  // A 1440 × 900 window at 200 %.
  const context = await browser.newContext({ viewport: { width: 720, height: 450 }, deviceScaleFactor: 2 });
  try {
    const page = await context.newPage();
    await gotoDeck(page);
    await page.getByTestId('topbar-open-navigation').click();
    await ready(page);
    for (const width of [200, 350, 480]) {
      await setColumn(page, width);
      // The drawer is short and the list is virtual, so read at the top and at the end.
      for (const end of ['start', 'end'] as const) {
        await (end === 'start' ? firstRow(page) : page.locator('[data-conversation-name]').last()).scrollIntoViewIfNeeded();
        await settle(page);
        const { labels } = await readInLook(page, 'blueprint', false);
        expect(labels.length, `labels at ${width} px`).toBeGreaterThan(0);
        expect.soft(problems(labels), `drawer at ${width} px (${end})`).toEqual([]);
      }
    }
  } finally {
    await context.close();
  }
});

test('on the phone the labels are whole', async ({ browser }) => {
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await phone.addInitScript((key) => {
      sessionStorage.setItem('overdeck.logoSting.played', '1');
      localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify([key]));
    }, THREAD_PROJECT.key);
    const page = await phone.newPage();
    await routeReads(page);
    await page.goto(`${dashboard.baseUrl}/m?tab=conversations`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-conversation-name="noted"]')).toBeAttached({ timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready);
    for (const theme of THEMES) {
      const { labels, heights } = await readInLook(page, theme, false);
      expect(labels, `every labelled row is read, ${theme}`).toHaveLength(9);
      expect.soft(problems(labels), `phone, ${theme}`).toEqual([]);
      expectHeights(heights, 56, 74, `phone, ${theme}`);
    }
  } finally {
    await phone.close();
  }
});

if (PICTURES) {
  test('pictures', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1400 }, deviceScaleFactor: 2 });
    try {
      const page = await context.newPage();
      await gotoDeck(page);
      await ready(page);
      await setColumn(page, 350);
      for (const look of LOOKS) {
        await readInLook(page, look.theme, look.dark);
        const file = `${PICTURES}-${look.theme}-${look.dark ? 'dark' : 'light'}.png`;
        await page.locator('[data-component="conversation-list-rows"]').screenshot({
          path: fileURLToPath(new URL(`../../../../docs/screenshots/pan-7516/${file}`, import.meta.url)),
        });
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(look.theme);
      }
    } finally {
      await context.close();
    }
  });
}
