/**
 * PAN-7826 — a settings path in an answer opens its place, against an isolated dashboard
 * (its own temp `OVERDECK_HOME` and port, never the operator's live one).
 *
 * One seeded conversation holds an old answer with the path of the issue, an unknown name and a
 * code block, with enough answers after it that the timeline must scroll. The spec clicks each
 * step, goes Back each time and checks that the answer is at the same height. The Connect Jira
 * button needs a signed-in overdeck.ai account, so the account and integration reads are answered
 * here. Pictures go to `test-results/pan-7826/` and are not committed.
 *
 * `npm run build` first: the fixture serves `dist`.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';

import { createConversation } from '../../../lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../lib/overdeck/infra.js';
import { claudeProjectDir, claudeProjectsRoot } from '../../../lib/runtimes/storage/claude-code.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const SHOT_DIR = join('test-results', 'pan-7826');
const NAME = 'pan-7826-settings-paths';
const ANSWER = [
  'Jira is not connected yet. Open **Settings → Tracker Keys → Connect Jira**, then sign in with your Atlassian account.',
  'There is no place Settings → Tracker Keys → Fancy thing, so its last name stays text.',
  '```\nSettings → Network\n```',
].join('\n\n');
const INTEGRATIONS = {
  directory: { signedIn: true, state: 'online' }, environmentId: 'env', installs: [], installsError: null, requests: [],
  delegation: { linear: false }, jiraSignIn: 'available', jiraBindings: { defaultSite: null, sites: [] },
};
const ACCOUNT = {
  signedIn: true, githubLogin: 'octocat', manageUrl: null, plan: null, relayIncluded: null, lapsedAt: null, tokenRejected: false, relay: null, canSignIn: true, accountError: null,
  signIn: { state: 'idle', authorizeUrl: null, message: null },
};

test.describe.configure({ mode: 'serial' });
test.setTimeout(180_000);

let dashboard: IsolatedDashboard;
let conversationId = 0;

/** Write the transcript and the conversation row into the temp home, before the server opens it. */
function seedConversation(home: string): void {
  const saved = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
  try {
    const sessionId = randomUUID();
    const projectDir = claudeProjectDir(home, claudeProjectsRoot(join(home, 'user-home')));
    mkdirSync(projectDir, { recursive: true });
    const start = Date.now() - 3_600_000;
    const records = Array.from({ length: 40 }, (_, i) => {
      const user = i % 2 === 0;
      const text = i === 5 ? ANSWER : `${user ? 'Question' : 'Answer'} ${i}.\n\n${'A line of an ordinary answer.\n\n'.repeat(user ? 1 : 6)}`;
      return JSON.stringify({
        type: user ? 'user' : 'assistant', sessionId, cwd: home, uuid: `m${i}`, parentUuid: i === 0 ? null : `m${i - 1}`,
        timestamp: new Date(start + i * 60_000).toISOString(),
        message: user
          ? { role: 'user', content: [{ type: 'text', text }] }
          : { id: `msg_m${i}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] },
      });
    });
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${records.join('\n')}\n`);
    createConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: home, claudeSessionId: sessionId, harness: 'claude-code', title: 'Connect Jira', workspaceId: null });
  } finally {
    closeOverdeckDatabase();
    if (saved === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = saved;
  }
}

test.beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), 'pan-7826-home-'));
  seedConversation(home);
  dashboard = await startIsolatedDashboard({ home, env: { HOME: join(home, 'user-home') } });
  const row = (await (await fetch(`${dashboard.baseUrl}/api/conversations/${NAME}`)).json()) as { id: number };
  conversationId = row.id;
});
test.afterAll(async () => {
  await dashboard?.stop();
});

async function openPage(browser: Browser, theme: 'light' | 'dark', options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  await context.addInitScript((value) => {
    localStorage.setItem('overdeck.ui.theme', value);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, theme);
  const { host } = new URL(dashboard.baseUrl);
  await context.route((url) => /^https?:$/.test(url.protocol) && url.host !== host, (route) => route.abort());
  const page = await context.newPage();
  await page.route('**/api/anywhere/integrations**', (route) => route.fulfill({ json: INTEGRATIONS }));
  await page.route('**/api/account', (route) => route.fulfill({ json: ACCOUNT }));
  return page;
}

const answerOf = (page: Page) => page.locator('[data-message-id]', { hasText: 'Jira is not connected yet' });

/** Scroll up until the old answer is shown, as a person does. */
async function showAnswer(page: Page): Promise<void> {
  const timeline = page.getByTestId('messages-timeline-scroll');
  await expect(page.getByText('Answer 39.')).toBeVisible({ timeout: 30_000 });
  await timeline.hover();
  await expect(async () => {
    await page.mouse.wheel(0, -900);
    await expect(answerOf(page).getByRole('link', { name: 'Connect Jira' })).toBeInViewport({ timeout: 300 });
  }).toPass({ timeout: 30_000 });
  await restingTop(page);
}

/** The height of the answer on the screen, once two reads agree. */
async function restingTop(page: Page): Promise<number> {
  let last = Number.NaN;
  await expect(async () => {
    const top = (await answerOf(page).boundingBox())!.y;
    const moved = Math.abs(top - last);
    last = top;
    expect(moved).toBeLessThanOrEqual(1);
  }).toPass({ intervals: [250], timeout: 15_000 });
  return last;
}

test('each step opens its place, and Back returns to the same height', async ({ browser }) => {
  const page = await openPage(browser, 'light');
  await page.goto(`${dashboard.baseUrl}/conv/${conversationId}`);
  await showAnswer(page);

  const answer = answerOf(page);
  await expect(answer.getByRole('link')).toHaveText(['Settings', 'Tracker Keys', 'Connect Jira', 'Settings', 'Tracker Keys']);
  await expect(answer.getByRole('link', { name: 'Connect Jira' })).toHaveAttribute('title', 'Open Settings → Tracker Keys → Connect Jira');
  await page.screenshot({ path: join(SHOT_DIR, 'answer-light.png') });

  const before = await restingTop(page);
  const connectJira = page.locator('#tracker-keys-connect-jira');
  const steps = [
    { name: 'Settings', check: () => expect(page.locator('#appearance')).toBeInViewport() },
    { name: 'Tracker Keys', check: () => expect(page.locator('#tracker-keys')).toBeFocused() },
    {
      name: 'Connect Jira',
      check: async () => {
        await expect(connectJira).toBeFocused();
        await expect(connectJira).toBeInViewport();
        await expect(connectJira).toHaveAttribute('data-settings-landed', '');
        await page.screenshot({ path: join(SHOT_DIR, 'connect-jira-marked.png') });
        await expect(connectJira).not.toHaveAttribute('data-settings-landed', '');
      },
    },
  ];
  for (const { name, check } of steps) {
    await answer.getByRole('link', { name, exact: true }).first().click();
    await expect(page).toHaveURL(/\/settings/);
    await check();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/conv/${conversationId}`));
    await expect(answer).toBeVisible();
    expect(Math.abs((await restingTop(page)) - before), `height after ${name}`).toBeLessThanOrEqual(2);
  }
  await page.context().close();
});

test('the answer in the dark theme', async ({ browser }) => {
  const page = await openPage(browser, 'dark');
  await page.goto(`${dashboard.baseUrl}/conv/${conversationId}`);
  await showAnswer(page);
  await page.screenshot({ path: join(SHOT_DIR, 'answer-dark.png') });
  await page.context().close();
});

test('on the phone a tap says that the setting is on the computer', async ({ browser }) => {
  const page = await openPage(browser, 'light', { viewport: { width: 390, height: 844 }, hasTouch: true });
  await page.goto(`${dashboard.baseUrl}/m?conversation=${conversationId}`);
  const step = answerOf(page).getByRole('button', { name: 'Connect Jira' });
  const timeline = page.getByTestId('messages-timeline-scroll');
  await expect(page.getByText('Answer 39.')).toBeVisible({ timeout: 30_000 });
  await timeline.hover();
  await expect(async () => {
    await page.mouse.wheel(0, -700);
    await expect(step).toBeInViewport({ timeout: 300 });
  }).toPass({ timeout: 30_000 });
  await restingTop(page);
  await page.screenshot({ path: join(SHOT_DIR, 'answer-phone.png') });
  await step.tap();
  const sheet = page.getByRole('dialog', { name: 'On the computer' });
  await expect(sheet).toContainText('Open there: Settings → Tracker Keys → Connect Jira');
  // The broadsheet theme clears the background of every direct child of #root.
  await expect(sheet).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.screenshot({ path: join(SHOT_DIR, 'phone-sheet.png') });
  await page.context().close();
});
