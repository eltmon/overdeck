/**
 * The Home composer toolbar keeps Send on the + row, right-most, at every
 * width the composer allows (PAN-6168, regression from PAN-6034).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), as pan-6033-home-sheet.spec.ts
 * does. `npm run build` first: the fixture serves the built frontend from
 * `dist`.
 *
 * No `toHaveScreenshot` baselines (D-7): every case attaches a card
 * screenshot as evidence, and the assertions are geometric (bounding boxes),
 * never pixel comparisons. Set PAN_6168_SCREENSHOTS=<dir> to also save each
 * screenshot to disk.
 */

import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { test, expect, type Page, type Locator } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { boxesInOneFrame, type Box } from './fixtures/one-frame-boxes.js';

test.setTimeout(120_000);

const SCREENSHOT_DIR = process.env.PAN_6168_SCREENSHOTS;
if (SCREENSHOT_DIR) mkdirSync(SCREENSHOT_DIR, { recursive: true });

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

/** Home without and with the agents and the cost (PAN-8034); the sheet is wider with them. */
type Mode = 'plain' | 'columns';

interface FixtureOptions {
  longProjectName?: boolean;
}

async function installFixtures(page: Page, mode: Mode, options: FixtureOptions = {}): Promise<void> {
  await page.addInitScript((form) => {
    if (form === 'columns') localStorage.setItem('overdeck:home-agents-and-cost', '1');
    // Measure the composer's full-width layout with the activity feed dismissed.
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    // A left side of 264 px with its menu: these widths are about the room it leaves (PAN-7480).
    localStorage.setItem('overdeck.ui.leftColumnWidth', '212');
  }, mode);

  const project = options.longProjectName
    ? { key: 'long', name: 'customer-onboarding-analytics-pipeline', path: '/home/user/Projects/long' }
    : { key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' };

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

async function openHome(page: Page, mode: Mode, options: FixtureOptions = {}): Promise<Locator> {
  await installFixtures(page, mode, options);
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
async function assertPreconditions(card: Locator, viewportWidth: number, projectName = 'overdeck'): Promise<void> {
  if (viewportWidth >= 640) {
    await expect(card.getByTestId('home-composer-model').getByText('Claude Fable 5 (1M context)')).toBeVisible();
  }
  await expect(card.getByRole('img', { name: 'Expensive model' })).toBeVisible();
  await expect(card.getByTestId('home-composer-send-mode')).toBeVisible();
  await expect(card.getByTestId('home-composer-effort')).toBeVisible();
  await expect(card.getByTestId('home-composer-project')).toHaveText(`In ${projectName}`);
}

const centerY = (box: Box) => box.y + box.height / 2;

async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error('expected a visible element with a bounding box');
  return result;
}

/** FR-1, FR-7: Send and its arrow sit on the + row (the toolbar's first row at sm and up), right-most. */
async function expectSendOnFirstRow(page: Page, card: Locator, viewportWidth: number): Promise<void> {
  const toolbar = card.getByTestId('home-composer-toolbar');
  const attach = card.getByRole('button', { name: 'Attach files' });
  const send = card.getByRole('button', { name: 'Start a conversation' });
  const arrow = card.getByRole('button', { name: 'Other ways to send' });

  // One frame: the delayed-updates banner moves Home down 35 px about 3 s after load (PAN-7031).
  const boxes = await boxesInOneFrame(page, {
    toolbar, attach, send, arrow,
    model: card.getByTestId('home-composer-model'),
    effort: card.getByTestId('home-composer-effort'),
    sendMode: card.getByTestId('home-composer-send-mode'),
    projectSlot: card.getByTestId('home-composer-project-slot'),
  });
  const attachCenterY = centerY(boxes.attach);
  expect(Math.abs(centerY(boxes.send) - attachCenterY)).toBeLessThanOrEqual(2);
  expect(Math.abs(centerY(boxes.arrow) - attachCenterY)).toBeLessThanOrEqual(2);

  const arrowRight = boxes.arrow.x + boxes.arrow.width;
  for (const button of await toolbar.getByRole('button').all()) {
    const buttonBox = await box(button);
    expect(arrowRight).toBeGreaterThanOrEqual(buttonBox.x + buttonBox.width - 0.5);
  }
  expect(arrowRight).toBeLessThanOrEqual(boxes.toolbar.x + boxes.toolbar.width);

  if (viewportWidth >= 700) {
    for (const name of ['model', 'effort', 'sendMode', 'projectSlot'] as const) {
      expect(Math.abs(centerY(boxes[name]) - attachCenterY), name).toBeLessThanOrEqual(4);
    }
  } else {
    // PAN-5976: below 640 px the pickers take their own row between the chip and +.
    for (const name of ['model', 'effort', 'sendMode'] as const) {
      expect(centerY(boxes[name]) - centerY(boxes.projectSlot), name).toBeGreaterThan(10);
      expect(attachCenterY - centerY(boxes[name]), name).toBeGreaterThan(10);
    }
  }

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewportWidth);
}

async function screenshot(testInfo: import('@playwright/test').TestInfo, card: Locator, name: string): Promise<void> {
  const body = await card.screenshot();
  await testInfo.attach(name, { body, contentType: 'image/png' });
  if (SCREENSHOT_DIR) await card.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`) });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6168 Home composer toolbar row', () => {
  const desktopCases: Array<{ mode: Mode; width: number; height: number }> = [];
  for (const mode of ['plain', 'columns'] as const) {
    for (const [width, height] of [[1600, 900], [1280, 800], [1024, 768]] as const) {
      desktopCases.push({ mode, width, height });
    }
  }

  for (const { mode, width, height } of desktopCases) {
    test(`${mode} at ${width}x${height} keeps Send on the first row with the full model label`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height } });
      try {
        const page = await context.newPage();
        const card = await openHome(page, mode);
        await assertPreconditions(card, width);

        await expectSendOnFirstRow(page, card, width);

        // FR-2: with the project chip "In overdeck", the model label is shown
        // in full, not truncated.
        const modelLabel = card.getByTestId('home-composer-model').locator('[class*="pickerLabel"]').first();
        const { scrollWidth, clientWidth } = await modelLabel.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

        await screenshot(test.info(), card, `${mode}-${width}`);
      } finally {
        await closeContextQuietly(context);
      }
    });
  }

  test('columns at 1024x768 beside the default left side keeps one row, with the model label cut short', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    try {
      const page = await context.newPage();
      const card = await openHome(page, 'columns');
      // Runs after the fixtures' script, on the reload.
      await page.addInitScript(() => localStorage.removeItem('overdeck.ui.leftColumnWidth'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertPreconditions(card, 1024);
      await expectSendOnFirstRow(page, card, 1024);
    } finally {
      await closeContextQuietly(context);
    }
  });

  test('plain at 700x800 keeps Send on the first row without horizontal scroll', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 700, height: 800 } });
    try {
      const page = await context.newPage();
      const card = await openHome(page, 'plain');
      await assertPreconditions(card, 700);
      await expectSendOnFirstRow(page, card, 700);
      await screenshot(test.info(), card, 'simple-700');
    } finally {
      await closeContextQuietly(context);
    }
  });

  for (const mode of ['plain', 'columns'] as const) {
    test(`${mode} at 390x844 (phone) keeps Send on the + row, project chip and pickers on their own rows`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      try {
        const page = await context.newPage();
        const card = await openHome(page, mode);
        await assertPreconditions(card, 390);
        await expectSendOnFirstRow(page, card, 390);
        await screenshot(test.info(), card, `${mode}-390`);
      } finally {
        await closeContextQuietly(context);
      }
    });
  }

  test('plain at 1280x800 with a long project name truncates the model label instead of wrapping', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      const card = await openHome(page, 'plain', { longProjectName: true });
      await assertPreconditions(card, 1280, 'customer-onboarding-analytics-pipeline');
      await expectSendOnFirstRow(page, card, 1280);

      // FR-5/FR-6: the model label may be truncated, but its title names the
      // full model, and the chip still fits — Send stays on `+`'s row.
      const modelTrigger = card.getByTestId('home-composer-model').getByRole('button');
      await expect(modelTrigger).toHaveAttribute('title', 'Claude Fable 5 (1M context)');

      await screenshot(test.info(), card, 'simple-1280-long-project');
    } finally {
      await closeContextQuietly(context);
    }
  });

  test('plain at 760x800 shows compact Send-mode and Thinking labels', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 760, height: 800 } });
    try {
      const page = await context.newPage();
      const card = await openHome(page, 'plain');
      await assertPreconditions(card, 760);

      const sendMode = card.getByTestId('home-composer-send-mode');
      const effort = card.getByTestId('home-composer-effort');
      await expect(sendMode.locator('[class*="pickerLabelCompact"]')).toBeVisible();
      await expect(sendMode.locator('[class*="pickerLabelFull"]').first()).toBeHidden();
      await expect(effort.locator('[class*="pickerLabelCompact"]')).toBeVisible();
      await expect(effort.locator('[class*="pickerLabelFull"]').first()).toBeHidden();
    } finally {
      await closeContextQuietly(context);
    }
  });

  test('columns at 1600x900 shows full Send-mode and Thinking labels', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    try {
      const page = await context.newPage();
      const card = await openHome(page, 'columns');
      await assertPreconditions(card, 1600);

      const sendMode = card.getByTestId('home-composer-send-mode');
      const effort = card.getByTestId('home-composer-effort');
      await expect(sendMode.locator('[class*="pickerLabelFull"]', { hasText: 'Send: normally' })).toBeVisible();
      await expect(sendMode.locator('[class*="pickerLabelCompact"]')).toBeHidden();
      await expect(effort.locator('[class*="pickerLabelFull"]', { hasText: 'Thinking: high' })).toBeVisible();
      await expect(effort.locator('[class*="pickerLabelCompact"]')).toBeHidden();
    } finally {
      await closeContextQuietly(context);
    }
  });
});
