/**
 * Home lays out for its own width, not the window's (PAN-7607). "Page width" is
 * the width of `<main>`, set inside a much wider window.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011). `npm run build` first: the fixture
 * serves the built frontend from `dist`.
 */

import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';
import { boxesInOneFrame, type Box } from './fixtures/one-frame-boxes.js';
import { setPageWidth, SWEEP_VIEWPORT } from './fixtures/page-sweep.js';

test.setTimeout(120_000);
// Headless Chromium hides scrollbars, which would shift every breakpoint.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const PROJECT_NAME = 'customer-onboarding-analytics-pipeline';

const PREREQUISITES = {
  platform: 'linux',
  allRequiredFound: true,
  checks: [
    { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
  ],
  auth: { claude: { ok: true, detail: 'Signed in' }, gh: { installed: true, ok: true } },
  backend: { name: 'herdr', available: true, reason: null },
  memory: { availableGb: 31.2, warnGb: 4, low: false },
};

const FABLE_MODEL = { id: 'claude-fable-5', name: 'Claude Fable 5 (1M context)', costPer1MTokens: 30 };

type Mode = 'simple' | 'advanced';

async function installFixtures(page: Page, mode: Mode): Promise<void> {
  await page.addInitScript((uiMode) => {
    localStorage.setItem('overdeck:ui-mode', uiMode);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, mode);

  const project = { key: 'long', name: PROJECT_NAME, path: '/home/user/Projects/long' };

  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [project] }));
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({
      response,
      json: { ...json, models: { ...json.models, default_conversation_model: FABLE_MODEL.id } },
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

async function openHome(page: Page, mode: Mode): Promise<void> {
  await installFixtures(page, mode);
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
}

const centerY = (box: Box) => box.y + box.height / 2;
const sameRow = (a: Box, b: Box) => Math.abs(centerY(a) - centerY(b)) <= 4;

/** The composer toolbar's controls, left to right in the one-row layout. */
async function toolbarBoxes(page: Page) {
  const card = page.getByTestId('home-composer-card');
  return boxesInOneFrame(page, {
    attach: card.getByRole('button', { name: 'Attach files' }),
    project: card.getByTestId('home-composer-project'),
    model: card.getByTestId('home-composer-model'),
    modelLabel: card.getByTestId('home-composer-model').locator('[class*="pickerLabel"]').first(),
    effort: card.getByTestId('home-composer-effort'),
    sendMode: card.getByTestId('home-composer-send-mode'),
    mic: card.getByRole('button', { name: 'Voice input' }),
    send: card.getByRole('button', { name: 'Start a conversation' }),
    arrow: card.getByRole('button', { name: 'Other ways to send' }),
  });
}

/** No control starts before the one to its left ends. */
function overlaps(row: Array<[string, Box]>): string[] {
  const sorted = [...row].sort((a, b) => a[1].x - b[1].x);
  return sorted.slice(1).flatMap(([name, box], i) => {
    const [before, left] = sorted[i]!;
    return box.x >= left.x + left.width - 0.5 ? [] : [`${before} overlaps ${name}`];
  });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-7607 Home lays out for its own width', () => {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode}: the composer toolbar follows the width of its card, not of the window`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: SWEEP_VIEWPORT });
      try {
        const page = await context.newPage();
        await openHome(page, mode);
        const card = page.getByTestId('home-composer-card');
        await expect(card.getByTestId('home-composer-project')).toHaveText(`In ${PROJECT_NAME}`);
        await expect(card.getByRole('img', { name: 'Expensive model' })).toBeVisible();
        await expect(card.getByTestId('home-composer-send-mode')).toBeVisible();

        for (const width of [736, 640, 620]) {
          await setPageWidth(page, width);
          const { modelLabel, ...controls } = await toolbarBoxes(page);
          for (const [name, box] of Object.entries(controls)) {
            expect(sameRow(box, controls.attach), `${name} is on the + row at ${width} px`).toBe(true);
          }
          expect(modelLabel.width, `model label at ${width} px`).toBeGreaterThanOrEqual(24);
          expect(overlaps(Object.entries(controls)), `at ${width} px`).toEqual([]);
          // The long project name gives way, not the model picker.
          const chipCutBy = await card.getByText(`In ${PROJECT_NAME}`).evaluate((el) => el.scrollWidth - el.clientWidth);
          expect(chipCutBy, `the project chip is cut short at ${width} px`).toBeGreaterThan(0);
        }

        await setPageWidth(page, 600);
        const { project, model, effort, sendMode, attach, mic, send } = await toolbarBoxes(page);
        for (const [name, box] of Object.entries({ effort, sendMode })) {
          expect(sameRow(box, model), `${name} is on the pickers row`).toBe(true);
        }
        for (const [name, box] of Object.entries({ mic, send })) {
          expect(sameRow(box, attach), `${name} is on the + row`).toBe(true);
        }
        expect(centerY(model) - centerY(project)).toBeGreaterThan(10);
        expect(centerY(attach) - centerY(model)).toBeGreaterThan(10);
      } finally {
        await closeContextQuietly(context);
      }
    });
  }
});
