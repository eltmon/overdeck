/**
 * Phone-width regression spec for Home (PAN-5976). Measures real layout at
 * 320, 360 and 390px wide: the text box, the button "Show agents and cost"
 * (PAN-8034), the project chip row, and that no toolbar text is visibly clipped (the
 * Thinking and Send-mode compact labels used to truncate to "hi…"/"nor…"
 * below about 430px — see pan-6168-home-composer-row.spec.ts for the general
 * composer-row toolbar spec this one complements).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 *
 * No `toHaveScreenshot` baselines: every case attaches a card screenshot as
 * evidence, and the assertions are geometric (bounding boxes, scrollWidth/
 * clientWidth), never pixel comparisons.
 */

import { test, expect, type Page, type Locator, type TestInfo } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { boxesInOneFrame, type Box } from './fixtures/one-frame-boxes.js';

test.setTimeout(120_000);

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
    { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3', install: { linux: '', mac: '', win: '' } },
    { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: true, version: '27', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

const FABLE_MODEL = { id: 'claude-fable-5', name: 'Claude Fable 5 (1M context)', costPer1MTokens: 30 };

async function installFixtures(page: Page, columns: boolean): Promise<void> {
  await page.addInitScript((shown) => {
    if (shown) localStorage.setItem('overdeck:home-agents-and-cost', '1');
    // Measure the composer's full-width layout with the activity feed dismissed.
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, columns);

  const project = { key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' };

  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({
      response,
      json: { ...json, models: { ...json.models, default_conversation_model: 'claude-fable-5' } },
    });
  });
  await page.route('**/api/settings/available-models', (route) => route.fulfill({ json: { anthropic: [FABLE_MODEL] } }));
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: PREREQUISITES }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 10.77 } } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/registry/features', (route) => route.fulfill({ json: { entries: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function openHome(page: Page, columns: boolean): Promise<Locator> {
  await installFixtures(page, columns);
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
  const card = page.getByTestId('home-composer-card');
  await expect(card).toBeVisible({ timeout: 10_000 });
  return card;
}

/**
 * Preconditions that must hold before measuring, so a case cannot pass
 * vacuously. Below max-sm (640px) the existing PAN-6032 rule hides the
 * model's text label, keeping only its icon and cost warning, so the label
 * check only applies at sm and up.
 */
async function assertPreconditions(card: Locator, viewportWidth: number): Promise<void> {
  if (viewportWidth >= 640) {
    await expect(card.getByTestId('home-composer-model').getByText('Claude Fable 5 (1M context)')).toBeVisible();
  }
  await expect(card.getByRole('img', { name: 'Expensive model' })).toBeVisible();
  await expect(card.getByTestId('home-composer-send-mode')).toBeVisible();
  await expect(card.getByTestId('home-composer-project')).toHaveText(/^In /);
}

const centerY = (box: Box) => box.y + box.height / 2;

async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error('expected a visible element with a bounding box');
  return result;
}

/**
 * FR-4: leaf elements under `toolbar` (no element children, non-empty
 * `innerText`) whose text is visually clipped (`scrollWidth > clientWidth`).
 * A hidden element (`display: none`) reports 0/0 and never matches. Shared by
 * the four phone-width cases and the mutation case below, so both exercise
 * the same scan.
 */
async function leafTruncationScan(toolbar: Locator): Promise<string[]> {
  return toolbar.evaluate((root) => {
    const clipped: string[] = [];
    const walk = (el: Element) => {
      if (el.classList.contains('sr-only')) return; // Words for a screen reader only (PAN-8428).
      if (el.children.length === 0) {
        const text = (el as HTMLElement).innerText?.trim();
        if (text && el.scrollWidth > el.clientWidth + 1) clipped.push(text);
      } else {
        for (const child of Array.from(el.children)) walk(child);
      }
    };
    walk(root);
    return clipped;
  });
}

async function screenshot(testInfo: TestInfo, card: Locator, name: string): Promise<void> {
  const body = await card.screenshot();
  await testInfo.attach(name, { body, contentType: 'image/png' });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-5976 Home phone-width layout', () => {
  const phoneCases: Array<{ columns: boolean; width: number; height: number }> = [
    { columns: true, width: 390, height: 844 },
    { columns: false, width: 390, height: 844 },
    { columns: true, width: 360, height: 800 },
    { columns: true, width: 320, height: 640 },
  ];

  for (const { columns, width, height } of phoneCases) {
    test(`${columns ? 'with' : 'without'} the agents and the cost at ${width}x${height} keeps the text box, the button of the columns, chip row and toolbar uncramped`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, isMobile: true, deviceScaleFactor: 2, hasTouch: true });
      try {
        const page = await context.newPage();
        const card = await openHome(page, columns);
        await assertPreconditions(card, width);

        const toolbar = card.getByTestId('home-composer-toolbar');
        const textBox = card.getByTestId('home-composer-input');
        const projectSlot = card.getByTestId('home-composer-project-slot');
        const pickers = card.getByTestId('home-composer-pickers');
        const attach = card.getByRole('button', { name: 'Attach files' });

        // FR-1: the text box is at least the card's clientWidth minus 32px.
        const cardWidth = await card.evaluate((el) => el.clientWidth);
        const textBoxBox = await box(textBox);
        expect(textBoxBox.width).toBeGreaterThanOrEqual(cardWidth - 32);

        // FR-2: the button fits inside the viewport, and the document has no
        // horizontal overflow.
        const button = page.getByRole('button', { name: `${columns ? 'Hide' : 'Show'} agents and cost`, exact: true });
        const { scrollWidth, clientWidth } = await button.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
        const columnsBox = await box(button);
        expect(columnsBox.x).toBeGreaterThanOrEqual(0);
        expect(columnsBox.x + columnsBox.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

        // FR-3: the project chip sits on its own row under the text box.
        const rows = await boxesInOneFrame(page, { toolbar, projectSlot, textBox });
        expect(rows.projectSlot.y).toBeGreaterThanOrEqual(rows.textBox.y + rows.textBox.height);
        expect(rows.projectSlot.width).toBeGreaterThanOrEqual(rows.toolbar.width - 32);

        // FR-4: no toolbar text is clipped, and the compact words show in full.
        const clipped = await leafTruncationScan(toolbar);
        expect(clipped, clipped.join(', ')).toEqual([]);
        const effort = card.getByTestId('home-composer-effort');
        const sendMode = card.getByTestId('home-composer-send-mode');
        await expect(effort.locator('[class*="pickerLabelCompact"] > span:not(.sr-only)')).toHaveText('high');
        await expect(effort.locator('[class*="pickerLabelCompact"] > span:not(.sr-only)')).toBeVisible();
        await expect(sendMode.locator('[class*="pickerLabelCompact"] > span:not(.sr-only)')).toHaveText('normal');
        await expect(sendMode.locator('[class*="pickerLabelCompact"] > span:not(.sr-only)')).toBeVisible();

        // FR-5: three rows — the pickers group sits between the project chip
        // and the +/mic/Send row; Send and its arrow stay on the + row,
        // right-most.
        const send = card.getByRole('button', { name: 'Start a conversation' });
        const arrow = card.getByRole('button', { name: 'Other ways to send' });
        const boxes = await boxesInOneFrame(page, { toolbar, projectSlot, pickers, attach, send, arrow });
        const attachCenterY = centerY(boxes.attach);
        expect(centerY(boxes.pickers) - centerY(boxes.projectSlot)).toBeGreaterThan(10);
        expect(attachCenterY - centerY(boxes.pickers)).toBeGreaterThan(10);
        expect(Math.abs(centerY(boxes.send) - attachCenterY)).toBeLessThanOrEqual(4);
        expect(Math.abs(centerY(boxes.arrow) - attachCenterY)).toBeLessThanOrEqual(4);

        const arrowRight = boxes.arrow.x + boxes.arrow.width;
        for (const button of await toolbar.getByRole('button').all()) {
          const buttonBox = await box(button);
          expect(arrowRight).toBeGreaterThanOrEqual(buttonBox.x + buttonBox.width - 0.5);
        }
        expect(arrowRight).toBeLessThanOrEqual(boxes.toolbar.x + boxes.toolbar.width);

        await screenshot(test.info(), card, `${columns ? 'columns' : 'plain'}-${width}`);
      } finally {
        await closeContextQuietly(context);
      }
    });
  }

  test('at 360x800 without the pickers-row classes clips the toolbar text', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, deviceScaleFactor: 2, hasTouch: true });
    try {
      const page = await context.newPage();
      const card = await openHome(page, false);
      await assertPreconditions(card, 360);

      const toolbar = card.getByTestId('home-composer-toolbar');
      const pickers = card.getByTestId('home-composer-pickers');

      // Proves the leaf truncation scan can fail: revert the WI-1 fix in the
      // page and confirm the Thinking/Send-mode compact labels clip again
      // (planning measured "high" 25px in 13px and "normal" 41px in 25px in
      // exactly this layout). No second build needed — this mutates the DOM
      // directly rather than changing source.
      await pickers.evaluate((el) => el.classList.remove('order-first', 'basis-full'));

      const clipped = await leafTruncationScan(toolbar);
      expect(clipped.length).toBeGreaterThan(0);
    } finally {
      await closeContextQuietly(context);
    }
  });
});
