/**
 * PAN-7817: office files open with the engine of `@betteroffice/*` in a real browser.
 *
 * The type-check and the unit tests do not see what these cases see: a script name the engine is
 * new to, the pixels a column width draws, and text that runs off the page. The page is the built
 * one, on an isolated dashboard: `npm run build` first.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { COLUMN_WORDS, openOfficeFile, startOfficeDashboard } from './fixtures/office-files.js';

test.setTimeout(120_000);

const OPEN = { timeout: 30_000 };

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  dashboard = await startOfficeDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

// The engines and their fonts come from the dashboard itself, also in the workers.
let requests: URL[] = [];
test.beforeEach(({ page }) => {
  requests = [];
  page.context().on('request', (request) => requests.push(new URL(request.url())));
});
test.afterEach(() => {
  const web = requests.filter((url) => url.protocol.startsWith('http'));
  expect(web.filter((url) => url.pathname.endsWith('.wasm'))).not.toEqual([]);
  expect(web.filter((url) => url.origin !== dashboard.baseUrl).map(String)).toEqual([]);
});

const viewer = (page: Page) => page.getByTestId('code-pane-viewer');

async function expectShown(page: Page, name: 'Page 1' | 'Slide 1'): Promise<void> {
  await expect(viewer(page).getByRole('group', { name, exact: true })).toBeVisible(OPEN);
  await expect(viewer(page).getByRole('link', { name: 'Download' })).toHaveCount(0);
}

for (const name of ['word-scripts.docx', 'word-asian.docx', 'word-missing-header.docx'] as const)
  test(`${name} shows its first page`, async ({ page }) => {
    await openOfficeFile(page, dashboard, name);
    await expectShown(page, 'Page 1');
  });

test('deck.pptx shows its first slide', async ({ page }) => {
  await openOfficeFile(page, dashboard, 'deck.pptx');
  await expectShown(page, 'Slide 1');
});

test('two justified columns stay beside each other and on the page', async ({ page }) => {
  await openOfficeFile(page, dashboard, 'word-columns.docx');
  await expectShown(page, 'Page 1');
  const paper = viewer(page).getByRole('group', { name: 'Page 1', exact: true });
  await expect(paper.locator('span', { hasText: COLUMN_WORDS.second }).first()).toBeAttached(OPEN);
  const edges = await paper.evaluate((element, words) => {
    const spans = [...element.querySelectorAll('span')].map((span) => ({
      text: span.textContent ?? '',
      box: span.getBoundingClientRect(),
    }));
    const of = (word: string) => spans.filter((span) => span.text.includes(word)).map((span) => span.box);
    return {
      page: element.getBoundingClientRect().right,
      text: Math.max(...spans.map((span) => span.box.right)),
      firstEnds: Math.max(...of(words.first).map((box) => box.right)),
      secondStarts: Math.min(...of(words.second).map((box) => box.left)),
    };
  }, COLUMN_WORDS);
  expect(edges.text).toBeLessThanOrEqual(edges.page);
  expect(edges.firstEnds).toBeLessThan(edges.secondStarts);
});

/** The size of the header row and of the row header, in pixels. */
const HEADER = { height: 20, width: 44 };

/**
 * Where the right edge of the second column or the lower edge of the second row is, in window pixels: the
 * middle of the second place in the header where the pointer turns into a resize handle.
 */
async function secondEdge(page: Page, grid: Locator, axis: 'column' | 'row'): Promise<number | undefined> {
  const box = (await grid.boundingBox())!;
  const column = axis === 'column';
  const start = column ? box.x + HEADER.width : box.y + HEADER.height;
  const end = column ? box.x + box.width : box.y + box.height;
  const isHandle = async (at: number) => {
    await (column
      ? page.mouse.move(at, box.y + HEADER.height / 2)
      : page.mouse.move(box.x + HEADER.width / 2, at));
    return (await grid.evaluate((element) => element.style.cursor)) === (column ? 'col-resize' : 'row-resize');
  };
  let handles = 0;
  // A handle is 9 pixels wide, so steps of 4 miss none; its ends are then found pixel by pixel.
  for (let at = start; at < end; at += 4) {
    if (!(await isHandle(at))) continue;
    let first = at;
    let last = at;
    while (await isHandle(first - 1)) first--;
    while (await isHandle(last + 1)) last++;
    if (++handles === 2) return (first + last) / 2;
    at = last;
  }
  return undefined;
}

async function drag(page: Page, grid: Locator, axis: 'column' | 'row', by: number): Promise<void> {
  const edge = await secondEdge(page, grid, axis);
  expect(edge).toBeDefined();
  const box = (await grid.boundingBox())!;
  const point = (at: number): [number, number] =>
    axis === 'column' ? [at, box.y + HEADER.height / 2] : [box.x + HEADER.width / 2, at];
  await page.mouse.move(...point(edge!));
  await page.mouse.down();
  await page.mouse.move(...point(edge! + by / 2));
  await page.mouse.move(...point(edge! + by));
  await page.mouse.up();
  await expect
    .poll(async () => Math.abs(((await secondEdge(page, grid, axis)) ?? Infinity) - (edge! + by)), OPEN)
    .toBeLessThanOrEqual(2);
}

test('a dragged column or row edge stays at the pointer when the standard font is Verdana 16', async ({ page }) => {
  await openOfficeFile(page, dashboard, 'sheet-verdana.xlsx');
  const grid = viewer(page).getByRole('grid');
  await expect(grid).toBeVisible(OPEN);
  await expect.poll(() => secondEdge(page, grid, 'column'), OPEN).toBeDefined();
  await drag(page, grid, 'column', 60);
  await drag(page, grid, 'column', -40);
  await drag(page, grid, 'row', 30);
});
