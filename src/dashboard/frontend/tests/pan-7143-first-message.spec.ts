/**
 * PAN-7143 WI-8: a message sent from Project Home shows at once in the new
 * conversation while its session starts, and exactly once after the transcript
 * has it. The messages read is held on a promise the test releases, which is
 * the pending first payload a slow start produces.
 *
 * Runs against an isolated dashboard; `npm run build` first. To save the two
 * start-state screenshots:
 *
 *   cd src/dashboard/frontend && FIRST_MESSAGE_SCREENSHOT_DIR=<dir> \
 *     npx playwright test tests/pan-7143-first-message.spec.ts -g png
 */
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { HOME, PROJECT_KEY, openSeededHome } from './fixtures/project-home.js';

test.setTimeout(120_000);
test.use({ viewport: { width: 1440, height: 900 } });

const NAME = 'conv-new';
const LINES = ['Fix the login redirect loop', 'It happens after the session cookie expires', 'Add a test that reproduces it first'];
const STARTING = 'Starting… Waiting for the session to start.';

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const boxOf = (page: Page) => page.getByTestId('home-message-box');
const fieldOf = (page: Page) => boxOf(page).getByRole('textbox', { name: 'Start a conversation or an issue' });
const rowOf = (page: Page) => page.getByTestId('first-message-row');
/** The rendered lines of a user bubble's text, as the viewer sees them (innerText honours layout). */
const renderedLines = (bubble: Locator) => bubble.locator('[class*="userMessageText"]').first()
  .evaluate((el) => (el as HTMLElement).innerText.split('\n').map((line) => line.trim()).filter(Boolean));

interface Harness {
  creates: Array<Record<string, unknown>>;
  messagePosts: string[];
  /** Answer every held messages read, now and later, with this transcript; the session is then alive. */
  release: (text: string) => void;
}

/** Open Home with a create that returns a not-yet-started row, and every messages read held. */
async function openHome(page: Page, theme: 'light' | 'dark' = 'light', row: Record<string, unknown> = {}): Promise<Harness> {
  await openSeededHome(page, dashboard.baseUrl, { theme });
  const conversation: Record<string, unknown> = {
    id: 42, name: NAME, title: 'New chat', tmuxSession: NAME, status: 'active', sessionAlive: false,
    createdAt: new Date().toISOString(), endedAt: null, lastAttachedAt: null, cwd: '/home/dev/Projects/overdeck',
    projectKey: PROJECT_KEY, model: 'claude-opus-5-5', harness: 'claude-code', issueId: null, ...row,
  };
  let created = false;
  let transcript: string | null = null;
  const held: Array<() => void> = [];
  const creates: Array<Record<string, unknown>> = [];
  const messagePosts: string[] = [];
  const answer = () => ({
    messages: transcript === null ? [] : [
      { id: 'u-1', role: 'user', text: transcript, createdAt: new Date().toISOString() },
      { id: 'a-1', role: 'assistant', text: 'Looking at the redirect now.', createdAt: new Date().toISOString(), completedAt: new Date().toISOString() },
    ],
    workLog: [],
    streaming: false,
  });

  await page.route('**/api/conversations', async (route) => {
    if (route.request().method() === 'POST') {
      creates.push(route.request().postDataJSON() as Record<string, unknown>);
      created = true;
      return route.fulfill({ json: conversation });
    }
    return route.fulfill({ json: created ? [conversation] : [] });
  });
  await page.route(/\/api\/conversations\/(42|conv-new)$/, (route) => route.fulfill({ json: conversation }));
  await page.route(/\/api\/conversations\/conv-new\/messages$/, async (route) => {
    if (transcript === null) await new Promise<void>((resolve) => { held.push(resolve); });
    await route.fulfill({ json: answer() }).catch(() => {});
  });
  await page.route(/\/api\/conversations\/conv-new\/message(s)?(\/[^?]*)?$/, (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    messagePosts.push(route.request().url());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(/\/api\/conversations\/conv-new\/kickoff$/, (route) => route.fulfill({ json: { held: false } }));
  await page.route(/\/api\/conversations\/conv-new\/bookmarks$/, (route) => route.fulfill({ json: { bookmarks: [] } }));
  await page.route(/\/api\/conversations\/conv-new\/scheduled-messages$/, (route) => route.fulfill({ json: { supported: true, limit: null, messages: [] } }));
  await page.route(/\/api\/conversations\/conv-new\/changes\?/, (route) => route.fulfill({ json: {
    conversation: NAME, repoRoot: '/home/dev/Projects/overdeck', rootId: null, branch: 'main', scope: 'conversation', uncommitted: [], commits: [],
    totals: { files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 },
  } }));

  return {
    creates,
    messagePosts,
    release: (text: string) => {
      transcript = text;
      conversation.sessionAlive = true;
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

async function typeLines(page: Page, lines: readonly string[]) {
  await page.locator(HOME).getByRole('button', { name: 'New conversation', exact: true }).click();
  await expect(fieldOf(page)).toBeFocused();
  for (const [i, line] of lines.entries()) {
    if (i > 0) await page.keyboard.press('Shift+Enter');
    await page.keyboard.type(line);
  }
}

async function expectStartState(page: Page, lines: readonly string[]) {
  const row = rowOf(page);
  await expect(row).toBeVisible({ timeout: 15_000 });
  for (const line of lines) await expect(row).toContainText(line);
  // FR-2: each line of the prompt renders on its own line.
  expect(await renderedLines(row)).toEqual([...lines]);
  await expect(page.getByTestId('first-message-notice')).toHaveText(STARTING);
}

async function expectOneCopyAfterRelease(page: Page, harness: Harness) {
  harness.release(LINES.join('\n'));
  await expect(rowOf(page)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText(LINES[0]!)).toHaveCount(1);
  // The transcript row that replaces it renders the same lines, so the bubble does not reflow.
  expect(await renderedLines(page.locator('[data-message-id="u-1"]'))).toEqual([...LINES]);
  expect(harness.creates).toHaveLength(1);
  expect(harness.messagePosts).toEqual([]);
}

test('Enter: the three-line prompt and "Starting…" show while the read is held, then one copy', async ({ page }) => {
  const harness = await openHome(page);
  await typeLines(page, LINES);
  await page.keyboard.press('Enter');
  await expectStartState(page, LINES);
  expect(harness.creates[0]).toMatchObject({ projectKey: PROJECT_KEY, message: LINES.join('\n') });
  await expectOneCopyAfterRelease(page, harness);
});

test('a click on Start conversation behaves the same as Enter', async ({ page }) => {
  const harness = await openHome(page);
  await typeLines(page, LINES);
  await boxOf(page).getByRole('button', { name: 'Start conversation' }).click();
  await expectStartState(page, LINES);
  await expectOneCopyAfterRelease(page, harness);
});

test('a 4,000-character prompt with a 300-character word wraps inside the bubble', async ({ page }) => {
  const harness = await openHome(page);
  const word = 'x'.repeat(300);
  const first = 'First line of a long prompt';
  const last = 'Last line of a long prompt';
  const middle = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: keep this sentence as part of the long prompt text.`);
  const text = [first, word, ...middle, last].join('\n');
  expect(text.length).toBeGreaterThan(3_900);
  await page.locator(HOME).getByRole('button', { name: 'New conversation', exact: true }).click();
  await fieldOf(page).fill(text);
  await page.keyboard.press('Enter');

  const row = rowOf(page);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row.getByText(first)).toBeVisible();
  await row.getByText(last).scrollIntoViewIfNeeded();
  await expect(row.getByText(last)).toBeVisible();
  const widths = await row.evaluate((el) => {
    const bubble = el.querySelector<HTMLElement>('[class*="userMessageBubble"]')!;
    return { scroll: bubble.scrollWidth, client: bubble.clientWidth };
  });
  expect(widths.scroll).toBeLessThanOrEqual(widths.client);
  expect(harness.messagePosts).toEqual([]);
});

test('a failed start keeps the text and shows the reason', async ({ page }) => {
  const harness = await openHome(page, 'light', { spawnError: 'claude exited: unknown model' });
  await typeLines(page, LINES);
  await page.keyboard.press('Enter');
  const row = rowOf(page);
  await expect(row).toBeVisible({ timeout: 15_000 });
  for (const line of LINES) await expect(row).toContainText(line);
  await expect(page.getByTestId('first-message-notice')).toContainText('Failed to start: claude exited: unknown model');
  await expect(row.getByRole('button', { name: 'Copy' })).toBeVisible();
  expect(harness.messagePosts).toEqual([]);
});

test('the text stays in its conversation across a switch to Home and back, and a reload', async ({ page }) => {
  const harness = await openHome(page);
  await typeLines(page, LINES);
  await page.keyboard.press('Enter');
  await expectStartState(page, LINES);

  const homeTab = page.getByRole('tab').filter({ hasText: /^Home$/ });
  const conversationTab = page.getByRole('tab').filter({ hasText: 'New chat' });
  await homeTab.click();
  await expect(page.locator(HOME)).toBeVisible();
  await expect(page.locator(HOME).getByText(LINES[0]!)).toHaveCount(0);
  await conversationTab.click();
  await expectStartState(page, LINES);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.evaluate(() => document.getElementById('pan-recovery-overlay')?.remove());
  await conversationTab.click();
  await expectStartState(page, LINES);
  expect(harness.messagePosts).toEqual([]);
});

for (const theme of ['light', 'dark'] as const) {
  test(`png: start state, ${theme} theme`, async ({ page }) => {
    await openHome(page, theme);
    await typeLines(page, LINES);
    await page.keyboard.press('Enter');
    await expectStartState(page, LINES);
    await page.evaluate(() => document.fonts.ready);
    const dir = process.env.FIRST_MESSAGE_SCREENSHOT_DIR;
    const file = `pan-7143-start-${theme}.png`;
    await page.screenshot({ path: dir ? path.join(dir, file) : test.info().outputPath(file), animations: 'disabled' });
  });
}
