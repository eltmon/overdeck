/**
 * PAN-8044: a stored model that its provider switched off, in Settings, in a new draft and in a started
 * conversation, at desktop width and at 390 px. Settings runs against the real settings API of an isolated
 * dashboard with its own home; `npm run build` first, because the fixture serves the built page.
 * PAN_8044_SHOTS=<folder> also writes pictures.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);

const SHOTS = process.env.PAN_8044_SHOTS;
const NOTICE = 'retired-model-notice';
const AT = '2026-12-29T12:00:00.000Z';
const CONVERSATION = {
  id: 8044, name: 'retired-model-fixture', tmuxSession: 'conv-retired-model-fixture', status: 'active', cwd: '/tmp/retired-model-fixture',
  issueId: null, createdAt: AT, endedAt: null, lastAttachedAt: null, claudeSessionId: '00000000-0000-0000-0000-000000008044',
  title: 'Retired model fixture', titleSource: 'manual', totalCost: 0, totalTokens: 0, archivedAt: null, model: 'grok-build-0.1', effort: null,
  harness: 'claude-code', forkStatus: null, forkRequest: null, forkRetryCount: 0, sessionAlive: true, pendingInputCount: 0, pendingInputKinds: [],
};

let dashboard: IsolatedDashboard;
let home: string;

test.beforeAll(async () => {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  home = mkdtempSync(path.join(tmpdir(), 'overdeck-pan-8044-'));
  writeFileSync(path.join(home, 'config.yaml'), [
    'workhorses:', '  mid: grok-build-0.1',
    'roles:', '  review:', '    model: grok-build-0.1',
    'conversations:', '  title_model: kimi-k2.6', '',
  ].join('\n'));
  dashboard = await startIsolatedDashboard({ home });
});

test.afterAll(async () => { await dashboard?.stop(); });

async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** The notice stays inside the window, and the page does not scroll sideways because of it. */
async function expectFits(page: Page): Promise<void> {
  const box = (await page.getByTestId(NOTICE).first().boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

test('Settings keeps the stored model, saves nothing by itself, and stores the successor on a click', async ({ page }) => {
  const saves: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().endsWith('/api/settings')) saves.push(request.postData() ?? '');
  });
  await page.goto(`${dashboard.baseUrl}/settings#model-routing-roles`);
  const card = page.getByTestId('role-card').filter({ has: page.getByLabel('Review model') });
  await expect(card.getByTestId(NOTICE)).toContainText('is no longer offered by xAI since 2026-11-19', { timeout: 30_000 });
  await expect(card.getByLabel('Review model')).toHaveValue('grok-build-0.1');
  await expect(page.getByLabel('Mid', { exact: true })).toHaveValue('grok-build-0.1');
  await expect(page.getByTestId(NOTICE).filter({ hasText: 'Moonshot' })).toHaveCount(1);
  await card.scrollIntoViewIfNeeded();
  await shot(page, 'settings-role');
  await page.getByLabel('Mid', { exact: true }).scrollIntoViewIfNeeded();
  await shot(page, 'settings-workhorse');
  await page.getByTestId(NOTICE).filter({ hasText: 'Moonshot' }).scrollIntoViewIfNeeded();
  await shot(page, 'settings-title-model');
  expect(saves).toEqual([]);

  await card.getByRole('button', { name: 'Use Grok 4.7' }).click();
  await expect(card.getByTestId(NOTICE)).toHaveCount(0);
  await expect(card.getByLabel('Review model')).toHaveValue('grok-4.7');
  expect(saves).toHaveLength(1);
  const written = readFileSync(path.join(home, 'config.yaml'), 'utf8');
  expect(written).toMatch(/review:\n\s+model: grok-4\.7/);
  // The other rows keep what the user stored.
  expect(written).toMatch(/mid: grok-build-0\.1/);
  expect(written).toMatch(/title_model: kimi-k2\.6/);
});

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height } });

    test('a new draft starts on the successor and says so until Dismiss', async ({ page }) => {
      await page.route('**/api/settings/available-models', (route) => route.fulfill({ json: {
        google: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon (1M context) — Antigravity', baseName: 'Gemini 4 Carbon (1M context)', costPer1MTokens: 10, harness: 'antigravity' }],
      } }));
      await page.goto(`${dashboard.baseUrl}/`);
      await page.evaluate(() => localStorage.setItem('conv-composer-model', 'gemini-4-argon'));
      await page.reload();
      const notice = page.getByTestId(NOTICE);
      await expect(notice).toContainText('Gemini 4 Argon is no longer offered by Google since 2026-12-15. It runs on Gemini 4 Carbon', { timeout: 30_000 });
      await expect(page.getByTestId('home-composer-model')).toContainText('Gemini 4 Carbon');
      await expectFits(page);
      await shot(page, `draft-${width}`);
      await notice.getByRole('button', { name: 'Dismiss' }).click();
      await expect(notice).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem('conv-composer-model'))).toBe('gemini-4-carbon');
      await page.reload();
      await expect(page.getByTestId('home-composer-model')).toContainText('Gemini 4 Carbon', { timeout: 30_000 });
      await expect(notice).toHaveCount(0);
    });

    test('a started conversation says what runs, and its button stores the successor', async ({ page }) => {
      let model = CONVERSATION.model;
      const posts: unknown[] = [];
      await seedEmptySnapshot(page);
      await page.route('**/api/conversations/*/messages**', (route) => route.fulfill({ json: {
        messages: [{ id: 'u1', role: 'user', text: 'Hello', createdAt: AT, sequence: 1 }, { id: 'a1', role: 'assistant', text: 'Hello back.', createdAt: AT, completedAt: AT, sequence: 2 }],
        workLog: [], streaming: false,
      } }));
      await page.route('**/api/conversations/*/switch-model', (route) => {
        posts.push(route.request().postDataJSON());
        model = 'grok-4.7';
        return route.fulfill({ json: { ...CONVERSATION, model } });
      });
      await page.route(`**/api/conversations/${CONVERSATION.id}`, (route) => route.fulfill({ json: { ...CONVERSATION, model } }));
      await page.route('**/api/conversations', (route) => route.fulfill({ json: [{ ...CONVERSATION, model }] }));
      await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
      await page.goto(`${dashboard.baseUrl}/conv/${CONVERSATION.id}`);

      const notice = page.getByTestId(NOTICE);
      await expect(notice).toContainText('is no longer offered by xAI since 2026-11-19. It runs on Grok 4.7', { timeout: 30_000 });
      await expectFits(page);
      await shot(page, `conversation-${width}`);
      const button = notice.getByRole('button', { name: 'Use Grok 4.7' });
      if (width === 390) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await button.click();
      await expect(notice).toHaveCount(0);
      expect(posts).toEqual([{ model: 'grok-4.7' }]);
    });
  });
}
