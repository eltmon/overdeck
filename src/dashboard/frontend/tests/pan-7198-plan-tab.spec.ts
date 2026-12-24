/**
 * PAN-7198: the Plan tab. An issue's plan in the new viewer, on the map, in the
 * dashboard's theme; the edits it shares with full screen; the live statuses; and
 * what shows for an issue that was started without a plan.
 *
 * Seeded with openSeededHome, against an isolated dashboard. `npm run build` first.
 * Screenshots go to `PLAN_TAB_SCREENSHOTS`, when that is set.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { openSeededHome, type HomeSeed } from './fixtures/project-home.js';

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 1000 } });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
/** Two items: `read` ("Save an article") blocks `check` ("Verify offline"). */
const SOURCE = readFileSync(join(REPO_ROOT, 'packages/xbrief/test/overdeck.xbrief.json'), 'utf8');
const PLAN = { source: SOURCE, statuses: { read: 'completed', check: 'in_progress' } as Record<string, string>, criticalPath: ['check'] };

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

async function openPlanTab(page: Page, answer: () => typeof PLAN | null, seed: Partial<HomeSeed> = {}): Promise<void> {
  await openSeededHome(page, dashboard.baseUrl, { theme: 'light', needsYou: false, ...seed });
  await page.route(/\/api\/workspaces\/PAN-101\/plan(\?.*)?$/, (route) => {
    const plan = answer();
    return plan ? route.fulfill({ json: plan }) : route.fulfill({ status: 404, json: { error: 'No xBRIEF plan found for this workspace' } });
  });
  await page.goto(`${dashboard.baseUrl}/command-deck/overdeck/PAN-101?tab=plan`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('drawer-tabs')).toBeVisible({ timeout: 30_000 });
}

const reader = (page: Page) => page.getByRole('region', { name: 'PAN-101 plan' });
const editor = (page: Page) => page.getByRole('dialog', { name: 'PAN-101 xBRIEF editor' });

async function shot(page: Page, name: string): Promise<void> {
  const folder = process.env['PLAN_TAB_SCREENSHOTS'];
  if (folder) await page.screenshot({ path: join(folder, `${name}.png`) });
}

test('the Plan tab opens the viewer on the dependency map', async ({ page }) => {
  await openPlanTab(page, () => PLAN);
  const plan = reader(page);
  await expect(plan.getByRole('heading', { name: 'Dependency map' })).toBeVisible({ timeout: 30_000 });
  await expect(plan.locator('[data-node-id]')).toHaveCount(2);
  await expect(plan.locator('[data-node-id="read"]')).toHaveAttribute('data-status', 'done');
  await expect(plan.locator('.legend')).toHaveText(/done.*happening now.*waiting its turn.*needs attention/);
  expect((await plan.boundingBox())!.height).toBeGreaterThanOrEqual(480);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await shot(page, '1-plan-tab-map');
});

test('an edit in full screen shows in the tab until it is discarded', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', (dialog) => { dialogs += 1; void dialog.dismiss(); });
  await openPlanTab(page, () => PLAN);
  await expect(reader(page).locator('nav .item').first()).toContainText('Save an article', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Expand xBRIEF full screen' }).click();
  await editor(page).locator('nav .item').first().click();
  await editor(page).getByRole('button', { name: 'Edit item' }).click();
  await editor(page).getByLabel('Title', { exact: true }).fill('Save a page');
  await editor(page).getByRole('button', { name: 'Apply changes' }).click();
  await expect(editor(page).getByRole('heading', { name: 'Save a page' })).toBeVisible();
  await shot(page, '2-full-screen-edit');
  await editor(page).getByRole('button', { name: 'Close document' }).click();

  await expect(editor(page)).toHaveCount(0);
  expect(dialogs).toBe(0);
  await expect(reader(page).locator('nav .item').first()).toContainText('Save a page');
  await page.getByRole('button', { name: 'Discard edits' }).click();
  await expect(reader(page).locator('nav .item').first()).toContainText('Save an article');
});

test('a refresh changes an item’s sign and keeps the page that is open', async ({ page }) => {
  let statuses = PLAN.statuses;
  await openPlanTab(page, () => ({ ...PLAN, statuses }), { agentLive: true });
  const row = reader(page).locator('nav .item').nth(1);
  await row.click({ timeout: 30_000 });
  await expect(row.locator('.mark')).toHaveClass(/in_progress/);
  statuses = { read: 'completed', check: 'completed' };
  await expect(row.locator('.mark')).toHaveClass(/completed/, { timeout: 15_000 });
  await expect(reader(page).locator('main .state')).toHaveText('Completed');
  await expect(reader(page).getByRole('heading', { name: 'Verify offline' })).toBeVisible();
});

/** Contrast of an element's text against what is behind it, through the shadow root. An SVG text stands on its box. */
function contrast(target: Locator): Promise<number> {
  return target.first().evaluate((element) => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const paint = (color: string) => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); };
    const luminance = () => {
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const behind: string[] = [];
    for (let node: Element | null = element; node;) {
      behind.unshift(getComputedStyle(node).backgroundColor);
      const root = node.getRootNode();
      node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    paint('white');
    behind.forEach(paint);
    const box = element.closest('g[data-node-id]')?.querySelector('rect');
    if (box) paint(getComputedStyle(box).fill);
    const back = luminance();
    const style = getComputedStyle(element);
    paint(box ? style.fill : style.color);
    const front = luminance();
    return (Math.max(back, front) + 0.05) / (Math.min(back, front) + 0.05);
  });
}

for (const language of ['broadsheet', 'ledger'] as const) {
  for (const mode of ['light', 'dark'] as const) {
    test(`the viewer follows ${language} ${mode} and its text is readable`, async ({ page }) => {
      await openPlanTab(page, () => PLAN, { theme: mode });
      const plan = reader(page);
      await expect(plan.locator('[data-node-id]')).toHaveCount(2, { timeout: 30_000 });
      // The theme is two attributes of <html>, so a switch reaches the open viewer without a render.
      await page.evaluate(({ language, dark }) => {
        document.documentElement.dataset.theme = language;
        document.documentElement.classList.toggle('dark', dark);
      }, { language, dark: mode === 'dark' });
      const [page_, dashboardBackground] = await plan.locator('#app').evaluate((app) => {
        const probe = document.createElement('div');
        probe.style.background = 'var(--background)';
        document.body.append(probe);
        const colors = [getComputedStyle(app).backgroundColor, getComputedStyle(probe).backgroundColor];
        probe.remove();
        return colors;
      });
      expect(page_).toBe(dashboardBackground);

      const read: Record<string, number> = {
        'box title': await contrast(plan.locator('[data-node-id="read"] text')),
        'box detail': await contrast(plan.locator('[data-node-id="read"] .fill-muted-foreground')),
        'list ID': await contrast(plan.locator('nav .item strong > span')),
        'list title': await contrast(plan.locator('nav .item > span > span')),
        header: await contrast(plan.locator('header .doc')),
        'header note': await contrast(plan.locator('header .snapshot')),
        'count chip': await contrast(plan.locator('nav .count')),
        legend: await contrast(plan.locator('.legend > span')),
      };
      await plan.getByRole('button', { name: 'Plan overview' }).click();
      read['title'] = await contrast(plan.locator('main h1'));
      read['paragraph'] = await contrast(plan.locator('main .rich p'));
      await plan.locator('nav .item').first().click();
      read['caption'] = await contrast(plan.locator('aside .cap'));
      read['selected row'] = await contrast(plan.locator('nav .item.selected > span > span'));
      await page.getByRole('button', { name: 'Expand xBRIEF full screen' }).click();
      await editor(page).locator('nav .item').first().click();
      await editor(page).getByRole('button', { name: 'Edit item' }).click();
      read['field'] = await contrast(editor(page).getByLabel('Title', { exact: true }));
      read['field label'] = await contrast(editor(page).locator('dialog .input span'));
      read['primary button'] = await contrast(editor(page).getByRole('button', { name: 'Apply changes' }));
      expect(Object.entries(read).filter(([, ratio]) => ratio < 4.5)).toEqual([]);
      await shot(page, `4-${language}-${mode}`);
    });
  }
}

test('an issue without a plan says so in the strip and shows the brief', async ({ page }) => {
  await page.route('**/api/issues/PAN-101/brief', (route) => route.fulfill({ json: { brief: {
    text: '# The brief\n\nMake one reader for PAN-101.', truncated: false, source: 'brief-file', conversation: { name: 'hoff', title: 'One GitHub reader' },
  } } }));
  await openPlanTab(page, () => null, { plan: 'missing' });
  const step = page.getByTestId('drawer-pipeline-strip').locator('button[data-phase="plan"]');
  await expect(step).toHaveAttribute('title', /^Started without a plan/);
  await expect(step.locator('.lucide-check')).toHaveCount(0);
  await expect(page.getByText('This issue was started without a plan.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('What the agent worked from: the handoff brief')).toBeVisible();
  await expect(page.getByText('Make one reader for PAN-101.')).toBeVisible();
  await shot(page, '5-no-plan-brief');
});

test('an issue without a plan or a brief shows its description', async ({ page }) => {
  await page.route('**/api/issues/PAN-101/brief', (route) => route.fulfill({ json: { brief: null } }));
  await page.route('**/api/issues/PAN-101', (route) => route.fulfill({ json: {
    id: 'PAN-101', identifier: 'PAN-101', title: 'One webhook-fed GitHub reader per machine', description: 'Read GitHub once per machine.',
    status: 'In Progress', state: 'in_progress', priority: 3, labels: [], url: 'https://github.test/issues/101', source: 'github',
    createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z',
  } }));
  await openPlanTab(page, () => null, { plan: 'missing' });
  await expect(page.getByText('What the agent worked from: the issue’s description')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('issue-no-plan').getByText('Read GitHub once per machine.')).toBeVisible();
});

test('the viewer fits a pane of 390 px and opens its outline', async ({ page }) => {
  await openPlanTab(page, () => PLAN);
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    main.style.flex = 'none';
    main.style.width = '390px';
  });
  const plan = reader(page);
  await expect(plan.getByRole('button', { name: 'Show outline' })).toBeVisible({ timeout: 30_000 });
  expect(await plan.locator('#app').evaluate((app) => app.scrollWidth - app.clientWidth)).toBeLessThanOrEqual(0);
  await expect(plan.locator('nav')).toBeHidden();
  await plan.getByRole('button', { name: 'Show outline' }).click();
  await expect(plan.locator('nav .item')).toHaveCount(2);
  await expect(plan.locator('nav .item').first()).toBeVisible();
});
