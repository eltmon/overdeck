/**
 * PAN-7110 WI-13: the conversation list drawn as threads, in a built
 * dashboard (NFR-1, NFR-4). Run `npm run build` first: the isolated
 * dashboard serves dist. Rows come from the WI-1 fixture (the PAN-6953
 * mockup's content); `/ws/rpc` is closed and the reads are routed.
 *
 * Paired screenshots against mockup column B are taken by
 * tests/profiling/pan-7110-compare-shots.spec.ts (local only).
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { boxesInOneFrame } from './fixtures/one-frame-boxes.js';
import { manyRows, threadArchivedRows, threadRows, THREAD_PROJECT, type ConversationPayload } from './fixtures/conversation-thread-rows.js';

const baseline = JSON.parse(readFileSync(new URL('../../../../docs/design/pan-7110/baseline.json', import.meta.url), 'utf8')) as {
  widths: { rowKinds: Record<string, string>; byColumnWidth: Record<string, Record<string, number>> };
  phone: { rowKinds: Record<string, string>; byViewportWidth: Record<string, Record<string, number>> };
};
const PAD = 'with every further detail that a long conversation title carries, so that it always overflows the room its row gives it';

let dashboard: IsolatedDashboard;
test.describe.configure({ mode: 'serial' });
test.setTimeout(240_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

/** Routes the reads and counts the archived-children requests. */
async function routeReads(page: Page, rows: ConversationPayload[]) {
  const archivedReads: string[] = [];
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.route('**/api/sync-status', (route) => route.fulfill({ json: { needed: false, banner: false } }));
  await page.route('**/api/settings/conversation-search/status', (route) => route.fulfill({ json: { enabled: false } }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [THREAD_PROJECT] }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/pipeline/membership?*', (route) => route.fulfill({ json: { status: 'ok' } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: rows }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/*/archived-children', (route) => {
    archivedReads.push(route.request().url());
    return route.fulfill({ json: { conversations: threadArchivedRows() } });
  });
  return archivedReads;
}

async function openDesktop(page: Page, rows: ConversationPayload[], height = 1400) {
  await page.setViewportSize({ width: 1440, height });
  await page.addInitScript(() => {
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.leftColumnConversationOrigin', 'all');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
  });
  const archivedReads = await routeReads(page, rows);
  await page.goto(`${dashboard.baseUrl}/command-deck/__all-projects__`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-component="conversation-list-rows"] [data-conversation-name]').first()).toBeVisible({ timeout: 30_000 });
  // With `/ws/rpc` closed, the 35 px "Live updates are delayed" banner mounts 3 s after load and pushes
  // every row down. A row hovered just before that is no longer under the mouse (PAN-7174).
  await expect(page.locator('[data-component="degraded-mode-banner"][data-phase="delayed"]')).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready);
  return archivedReads;
}

const row = (page: Page, name: string) => page.locator(`[data-conversation-name="${name}"]`);

/**
 * Hovers a row until it stands still under the mouse with its actions on, then clicks its menu button.
 * The actions take no pointer events unless the row is hovered, and Playwright checks what lies at the
 * click point before it moves the mouse, so a click on a row that moved away never succeeds (PAN-7174).
 */
async function openRowMenu(target: Locator) {
  await expect(async () => {
    await target.hover();
    await expect(target.getByTestId('conversation-actions')).toHaveCSS('opacity', '1', { timeout: 1_000 });
    const settled = await target.evaluate((el) => new Promise<boolean>((resolve) => {
      const top = el.getBoundingClientRect().top;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve(el.getBoundingClientRect().top === top && el.matches(':hover'));
      }));
    }));
    expect(settled, 'the row stands still under the mouse').toBe(true);
  }).toPass({ timeout: 10_000 });
  await target.getByRole('button', { name: /^More actions for / }).click();
}

async function setColumn(page: Page, width: number) {
  await page.getByTestId('left-column').evaluate((el, w) => {
    el.style.width = `${w}px`; el.style.minWidth = `${w}px`; el.style.maxWidth = `${w}px`;
  }, width);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/**
 * Every row's meta line (or lane line) fits its row and ends exactly at the row's shared right edge
 * (`rightInset` px in), and a model, when shown, sits at that edge. Returns the rows that break it.
 */
async function lineOverflows(page: Page, rightInset: number) {
  return page.locator('[data-row-kind]').evaluateAll((rows, inset) => rows.flatMap((row) => {
    const line = row.querySelector<HTMLElement>('[data-testid="conversation-meta-line"], [data-testid="lane-line"]');
    if (!line || line.offsetParent === null) return [];
    const rowRight = row.getBoundingClientRect().right;
    const lineRight = line.getBoundingClientRect().right;
    const model = line.querySelector<HTMLElement>('[data-testid="row-model"]');
    const problems: string[] = [];
    if (line.scrollWidth > line.clientWidth + 1) problems.push(`overflows by ${line.scrollWidth - line.clientWidth}px`);
    if (Math.abs(lineRight - (rowRight - inset)) > 0.5) problems.push(`ends ${(lineRight - (rowRight - inset)).toFixed(1)}px from the shared edge`);
    if (model && Math.abs(model.getBoundingClientRect().right - lineRight) > 1) problems.push(`model ${(lineRight - model.getBoundingClientRect().right).toFixed(1)}px short of the edge`);
    return problems.length ? [`${row.getAttribute('data-conversation-name') ?? row.getAttribute('data-row-kind')}: ${problems.join(', ')}`] : [];
  }), rightInset);
}

for (const look of ['broadsheet', 'ledger'] as const) {
  test(`threads, lanes, side branches, notes and archived children (${look})`, async ({ page }) => {
    const archivedReads = await openDesktop(page, threadRows());
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, look);
    // The launcher's 21 lanes start closed (PAN-7107); open them.
    await page.getByRole('button', { name: /^Show 21 lanes.* of Run the keyboard and layout polish pass/ }).click();

    const chain = ['exp0', 'exp1', 'exp2', 'exp3'];
    for (const width of [240, 320, 420]) {
      for (const dark of [false, true]) {
        await setColumn(page, width);
        await page.evaluate((on) => document.documentElement.classList.toggle('dark', on), dark);
        const locators = Object.fromEntries(chain.flatMap((name) => [
          // The 14 px mark box, not the glyph centered inside it.
          [`${name}-mark`, row(page, name).locator('[data-status-kind]').locator('xpath=..')],
          [`${name}-title`, row(page, name).getByTestId('conversation-title')],
        ]));
        const boxes = await boxesInOneFrame(page, locators);
        for (const name of chain) {
          expect(Math.abs(boxes[`${name}-mark`]!.x - boxes['exp0-mark']!.x), `${name} mark at ${width} px`).toBeLessThan(0.5);
          expect(Math.abs(boxes[`${name}-title`]!.x - boxes['exp0-title']!.x), `${name} title at ${width} px`).toBeLessThan(0.5);
        }
        expect(await page.locator('[data-component="conversation-list-rows"]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await lineOverflows(page, 8), `meta and lane lines at ${width} px (${dark ? 'dark' : 'light'})`).toEqual([]);
      }
    }

    // One Latest per thread.
    const latestInChain = await Promise.all(chain.map((name) => row(page, name).getByText('Latest', { exact: true }).count()));
    expect(latestInChain).toEqual([0, 0, 0, 1]);
    // views0 has two successors: the newer continues the thread, the other is a side branch.
    await expect(row(page, 'views1')).toHaveAttribute('data-row-kind', 'member');
    await expect(row(page, 'viewsZ')).toHaveAttribute('data-row-kind', 'branch');
    await expect(row(page, 'viewsZ')).toContainText('Side branch');

    // 21 lanes: builders, the verifier and the play lane one indent in, critics one more.
    const lanes = await page.locator('[data-row-kind="lane"]').evaluateAll((els) => els.map((el) => ({
      name: el.getAttribute('data-conversation-name'), indent: (el as HTMLElement).style.getPropertyValue('--indent'),
      barEnd: /barEnd/.test(el.className),
    })));
    const polLanes = lanes.filter((lane) => /^(b|c|v|p)\d+$/.test(lane.name ?? ''));
    expect(polLanes).toHaveLength(21);
    for (const lane of polLanes) expect(lane.indent, lane.name!).toBe(lane.name!.startsWith('c') ? '2' : '1');
    // The bar ends on the family's last lane, so it is never drawn beside the next family.
    expect(polLanes.filter((lane) => lane.barEnd).map((lane) => lane.name)).toEqual([polLanes[polLanes.length - 1]!.name]);

    // A failed handoff: one sentence, the reason in its tooltip.
    const fallback = row(page, 'views1').locator('[data-note="fallback"]');
    await expect(fallback).toHaveText('Handoff failed. Started from a summary instead.');
    await expect(fallback).toHaveAttribute('title', /handoff-request-failed/);
    // The offline linked row: its machine chip and an offline note.
    const offline = row(page, '@env-laptop/off');
    await expect(offline.getByTestId('linked-machine-chip')).toBeVisible();
    await expect(offline.locator('[data-note="offline"]')).toHaveText('Offline, no saved copy');

    // Select mode (WI-11): every row moves together, so the thread keeps one mark x and one title edge.
    await setColumn(page, 320);
    // Shift+click with no anchor adds the row to the selection (the Select menu item is unit-tested).
    // The chain's own root is picked: the list is virtual, and with 21 lanes open a row further down
    // (for example `guide`) may not be mounted, while the chain measured below must be.
    await row(page, 'exp0').getByTestId('conversation-title').click({ modifiers: ['Shift'] });
    await expect(page.getByText('1 selected')).toBeVisible();
    const picked = await boxesInOneFrame(page, Object.fromEntries(chain.flatMap((name) => [
      [`${name}-mark`, row(page, name).locator('[data-status-kind]').locator('xpath=..')],
      [`${name}-title`, row(page, name).getByTestId('conversation-title')],
    ])));
    for (const name of chain) {
      expect(Math.abs(picked[`${name}-mark`]!.x - picked['exp0-mark']!.x), `${name} mark while selecting`).toBeLessThan(0.5);
      expect(Math.abs(picked[`${name}-title`]!.x - picked['exp0-title']!.x), `${name} title while selecting`).toBeLessThan(0.5);
    }
    await expect(row(page, 'exp0').getByRole('checkbox', { name: /^Select / })).toBeChecked();
    await expect(row(page, 'exp1').getByRole('checkbox', { name: /^Select / })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByText('1 selected')).toHaveCount(0);

    // Rename on a lane: the input takes the key's place and keeps a usable width (a lane with a badge).
    for (const width of [264, 420]) {
      await setColumn(page, width);
      const lane = row(page, 'expB');
      await openRowMenu(lane);
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
      const input = lane.getByRole('textbox', { name: 'Rename expB' });
      await expect(input).toBeFocused();
      const [inputBox, rowBox] = await Promise.all([input.boundingBox(), lane.boundingBox()]);
      expect(inputBox!.width, `lane rename input at ${width} px`).toBeGreaterThan(rowBox!.width * (width <= 400 ? 0.6 : 0.4));
      await page.keyboard.press('Escape');
      await expect(input).toHaveCount(0);
    }

    // Archived children: no request while closed, one when opened, two archive icons.
    const line = page.locator('[data-row-kind="archive-line"][data-archive-parent="views0"]');
    await expect(line).toHaveText(/2 archived conversations/);
    expect(archivedReads).toEqual([]);
    await line.click();
    await expect(page.locator('[data-row-kind="archived"]')).toHaveCount(2);
    expect(archivedReads).toHaveLength(1);
    await expect(page.locator('[data-row-kind="archived"] [data-testid="archived-mark"]')).toHaveCount(2);
    for (const width of [240, 320, 420]) {
      await setColumn(page, width);
      expect(await lineOverflows(page, 8), `meta and lane lines with archived rows open at ${width} px`).toEqual([]);
    }
    // A click opens the archived conversation in the deck.
    await row(page, 'viewsX').click();
    await expect(page).toHaveURL(/900/);
  });
}

test('no title is narrower than before, per width and row kind (NFR-1)', async ({ page, browser }) => {
  const padded = threadRows().map((r) => ({ ...r, title: `${String(r.title)} ${PAD}` }));
  const titleOf = new Map(padded.map((r) => [String(r.name), String(r.title)]));
  await openDesktop(page, padded);
  for (const [width, kinds] of Object.entries(baseline.widths.byColumnWidth)) {
    await setColumn(page, Number(width));
    for (const [kind, name] of Object.entries(baseline.widths.rowKinds)) {
      const measured = await row(page, name).getByTestId('conversation-title').evaluate((el) => el.clientWidth);
      expect(measured, `${kind} (${titleOf.get(name)?.slice(0, 20)}…) at ${width} px`).toBeGreaterThanOrEqual(kinds[kind]!);
    }
  }

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await phone.addInitScript((key) => {
      sessionStorage.setItem('overdeck.logoSting.played', '1');
      localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify([key]));
    }, THREAD_PROJECT.key);
    const phonePage = await phone.newPage();
    await routeReads(phonePage, padded);
    await phonePage.goto(`${dashboard.baseUrl}/m?tab=conversations`, { waitUntil: 'domcontentloaded' });
    for (const [kind, name] of Object.entries(baseline.phone.rowKinds)) {
      const title = row(phonePage, name).getByTestId('conversation-title');
      await expect(title).toBeVisible({ timeout: 30_000 });
      expect(await title.evaluate((el) => el.clientWidth), kind).toBeGreaterThanOrEqual(baseline.phone.byViewportWidth['390']![kind]!);
    }
  } finally {
    await phone.close();
  }
});

test('300 conversations mount at most 45 rows at 264 px and 900 px, before and after scrolling to the end (NFR-2)', async ({ page }, testInfo) => {
  await openDesktop(page, manyRows(300), 900);
  const listRows = page.locator('[data-component="conversation-list-rows"]');
  const mounted = () => listRows.evaluate((el) => el.querySelectorAll('[data-index]').length);
  const before = await mounted();
  await listRows.evaluate(async (el) => {
    let scroller: HTMLElement | null = el.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    for (let i = 0; i < 200 && scroller; i++) {
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
  const after = await mounted();
  await testInfo.attach('mounted-rows', { body: JSON.stringify({ before, after }), contentType: 'application/json' });
  expect(before).toBeLessThanOrEqual(45);
  expect(after).toBeLessThanOrEqual(45);
  expect(after).toBeGreaterThan(0);
});

test('the phone list draws the same threads at 390 px with no horizontal scroll', async ({ browser }) => {
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await phone.addInitScript((key) => {
      sessionStorage.setItem('overdeck.logoSting.played', '1');
      localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify([key]));
    }, THREAD_PROJECT.key);
    const page = await phone.newPage();
    const archivedReads = await routeReads(page, threadRows());
    await page.goto(`${dashboard.baseUrl}/m?tab=conversations`, { waitUntil: 'domcontentloaded' });
    await expect(row(page, 'exp3')).toBeVisible({ timeout: 30_000 });

    const marks = await boxesInOneFrame(page, Object.fromEntries(['exp0', 'exp1', 'exp2', 'exp3'].map((name) => [name, row(page, name).locator('[data-status-kind]').locator('xpath=..')])));
    for (const box of Object.values(marks)) expect(Math.abs(box.x - marks.exp0.x)).toBeLessThan(0.5);
    await expect(row(page, 'exp3')).toContainText('Latest');
    await expect(row(page, 'viewsZ')).toHaveAttribute('data-row-kind', 'branch');
    await expect(row(page, 'expA')).toHaveAttribute('data-row-kind', 'lane');

    const line = page.locator('[data-row-kind="archive-line"]');
    expect(archivedReads).toEqual([]);
    await line.tap();
    await expect(page.locator('[data-row-kind="archived"]')).toHaveCount(2);
    expect(archivedReads).toHaveLength(1);

    // Every row and toggle is a 44 px tap target, and nothing scrolls sideways.
    const short = await page.locator('[role="tree"] [role="treeitem"], [role="tree"] button[aria-expanded]').evaluateAll((els) => els
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .map((el) => ({ label: el.getAttribute('aria-label') ?? el.textContent?.slice(0, 30), height: el.getBoundingClientRect().height }))
      .filter((target) => target.height < 44));
    expect(short).toEqual([]);
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= document.scrollingElement!.clientWidth)).toBe(true);
    expect(await lineOverflows(page, 12), 'phone meta and lane lines').toEqual([]);
  } finally {
    await phone.close();
  }
});
