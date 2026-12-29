/**
 * PAN-7868: the composer's `/` menu lists skills in every harness, shows name
 * hits before description hits, and greys out what the harness cannot run.
 *
 * Runs against an isolated dashboard (own temp OVERDECK_HOME, never the
 * operator's live :3011), on the pan-6714 pattern (popout conversation,
 * /ws/rpc closed). `npm run build` first: the fixture serves the built
 * frontend from dist. Set SLASH_SKILLS_SCREENSHOT_DIR to keep the pictures.
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

const SCREENSHOT_DIR = process.env.SLASH_SKILLS_SCREENSHOT_DIR;
const CONVERSATION_ID = 7868;
const CONVERSATION_NAME = 'conv-7868-slash-skills';

const HARNESSES = [
  { harness: 'claude-code', model: 'claude-opus-5-6', greyed: false, picked: /^\/pan-consolidate-conversations\s*$/ },
  { harness: 'codex', model: 'gpt-6.3-astra', greyed: false, picked: /^\$pan-consolidate-conversations\s*$/ },
  { harness: 'antigravity', model: 'gemini-3-pro', greyed: true, picked: null },
] as const;

const VIEWS = [
  { view: 'light', colorMode: 'light', viewport: { width: 1280, height: 900 } },
  { view: 'dark', colorMode: 'dark', viewport: { width: 1280, height: 900 } },
  { view: 'phone', colorMode: 'light', viewport: { width: 390, height: 844 } },
] as const;

const SKILLS = [
  { name: 'pan-consolidate-conversations', description: 'Merge several conversations into one and hand the work on.' },
  { name: 'pan-code-review', description: 'Review the changes of a branch.' },
  { name: 'pan-worker', description: 'Give a bounded task to a worker agent.' },
  { name: 'grilling', description: 'Question a plan until it holds.' },
  { name: 'bug-fix', description: 'Find the cause of a bug, then fix it.' },
  { name: 'refactor', description: 'Consolidate and simplify code without a change in behavior.' },
  { name: 'write-spec', description: 'Write a specification from an idea.' },
  { name: 'ffmpeg', description: 'Convert, cut and join video and audio.' },
].map((skill) => ({ ...skill, enabled: true, origin: 'overdeck', userInvoked: false }));

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
  if (SCREENSHOT_DIR) mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

test.afterAll(async () => {
  await dashboard?.stop();
});

async function openConversation(page: Page, harness: string, model: string, colorMode: string): Promise<void> {
  await page.addInitScript((mode) => {
    localStorage.setItem('overdeck.ui.theme', mode);
    localStorage.setItem('overdeck.ui.designLanguage', 'broadsheet');
  }, colorMode);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json: { ...json, ui: { ...json.ui, theme: 'broadsheet' } } });
  });
  await page.route(`**/api/conversations/${CONVERSATION_ID}`, (route) => route.fulfill({
    json: {
      id: CONVERSATION_ID, name: CONVERSATION_NAME, tmuxSession: CONVERSATION_NAME, status: 'active',
      cwd: '/repos/overdeck', sessionAlive: true, harness, model,
    },
  }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/conversations/${CONVERSATION_NAME}/**`, (route) => route.fulfill({
    json: route.request().url().includes('/messages') ? { messages: [], workLog: [], streaming: false } : [],
  }));
  await page.route('**/api/skills/overrides*', (route) => route.fulfill({ json: { skills: SKILLS } }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/popout/conversation/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-composer-editor]')).toBeVisible({ timeout: 30_000 });
}

/** Types `text` into the emptied composer and returns the open menu. */
async function openMenu(page: Page, text: string) {
  await page.locator('[data-composer-editor]').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(text);
  const menu = page.getByRole('listbox', { name: 'Slash commands' });
  await expect(menu).toBeVisible();
  return menu;
}

for (const { harness, model, greyed, picked } of HARNESSES) {
  for (const { view, colorMode, viewport } of VIEWS) {
    test(`skills in the / menu: ${harness}, ${view}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1, colorScheme: colorMode });
      const page = await context.newPage();
      await openConversation(page, harness, model, colorMode);

      for (const [filter, picture] of [['/pan-', 'pan'], ['/consol', 'consol']] as const) {
        const menu = await openMenu(page, filter);
        const skill = menu.getByRole('option').filter({ hasText: '/pan-consolidate-conversations' });
        await expect(skill).toHaveCount(1);

        if (greyed) {
          await expect(skill).toHaveAttribute('aria-disabled', 'true');
          await expect(skill).toContainText("Antigravity can't run skills in Overdeck.");
          await expect(menu.getByText(/matching skills? can't run here/)).toBeVisible();
          // Greyed rows close the list, and the first row that can be picked is selected.
          await expect(menu.getByRole('option').last()).toHaveAttribute('aria-disabled', 'true');
          await expect(menu.getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
        } else {
          await expect(skill).not.toHaveAttribute('aria-disabled', 'true');
          if (filter === '/pan-') {
            // The three pan-… skills in name order, before every /pan command.
            for (const [index, name] of ['pan-code-review', 'pan-consolidate-conversations', 'pan-worker'].entries()) {
              await expect(menu.getByRole('option').nth(index)).toContainText(`/${name}`);
            }
          }
          await expect(menu.getByText(/can't run here/)).toHaveCount(0);
        }

        // The whole menu is on the screen, and nothing makes the page scroll sideways.
        const box = (await menu.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

        if (SCREENSHOT_DIR) {
          if (greyed) await skill.scrollIntoViewIfNeeded();
          await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${harness}-${picture}-${view}.png`) });
        }
      }

      if (picked && view === 'light') {
        await page.keyboard.press('Escape');
        const menu = await openMenu(page, '/pan-consol');
        await menu.getByRole('option').first().click();
        await expect(page.locator('[data-composer-editor]')).toHaveText(picked);
      }

      await closeContextQuietly(context);
    });
  }
}
