/**
 * PAN-8026: the top of an issue and its message box, in a real browser. The drawer and the full page show the same
 * sentence and the same one button (or question) at 1440 and 390 px, on every tab the message box is inside the window,
 * and nothing is wider than its frame. A failed answer keeps what was typed, in the drawer and in the top bar, and no
 * popup covers the card. A question that was put aside is still in its issue, a narrow window scrolls to the message box
 * under a long question, and a press or an answer says that it was sent.
 *
 * On an isolated dashboard with a seeded store, in the browser context of the test; no answer, message or start reaches
 * the server. `npm run build` first. Pictures go to docs/screenshots/pan-8026/.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { WS_METHODS } from '@overdeck/contracts';
import { contrast } from './fixtures/contrast.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { minutesAgo, seedSimplePage, snapshotEntry, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);

const PICTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8026');
const TITLE = 'Remember the last open project';
const DESCRIPTION = 'When Overdeck opens, it shows the first project of the list. It should open the project that was open last, also after a restart.';

const PR = { url: 'https://github.com/acme/demo/pull/9', number: 9, state: 'open', reviewState: 'none', checks: 'green', mergeable: true };
const QUESTION = {
  toolUseId: 'tu-1',
  askedAt: minutesAgo(3),
  questions: [{ question: 'Which project should open first?', context: 'Both are open now.', options: [{ label: 'The last one', description: 'As it was before.' }, { label: 'The first in the list' }] }],
};
const agent = (over: object = {}) => ({ id: 'agent-pan-1', ...over });
const asking = agent({ hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: QUESTION });
const stopped = [agent({ status: 'stopped' })];

interface State {
  name: string;
  seed: Record<string, unknown>;
  sentence: string;
  /** The one button at the top; null when there is none. */
  button: string | null;
}

const STATES: State[] = [
  { name: 'planned', seed: { issue: { hasPlan: true }, derived: { state: 'planned', planWritten: true } }, sentence: 'Planned, not started', button: 'Start work' },
  { name: 'working', seed: { issue: { state: 'in_progress' }, agents: [agent()], derived: { state: 'working', agentLive: true } }, sentence: 'An agent writes the code', button: null },
  { name: 'question', seed: { issue: { state: 'in_progress' }, agents: [asking], derived: { state: 'working', agentLive: true, attention: 'needs-you' } }, sentence: 'The agent has a question', button: null },
  { name: 'changes-requested', seed: { issue: { state: 'in_review' }, agents: [agent()], derived: { state: 'changes-requested', agentLive: true, pr: { ...PR, reviewState: 'changes-requested' } } }, sentence: 'The review found problems', button: 'Tell the agent to fix them' },
  { name: 'ready', seed: { issue: { state: 'in_review' }, agents: stopped, derived: { state: 'ready', pr: { ...PR, reviewState: 'approved', approvedAtHead: true } } }, sentence: 'Ready to merge', button: 'Merge to main' },
  { name: 'parked', seed: { issue: { hasPlan: true, labels: ['parked'] }, derived: { state: 'parked', planWritten: true } }, sentence: 'Parked', button: 'Unpark' },
  { name: 'merged', seed: { issue: { state: 'in_review' }, agents: stopped, derived: { state: 'merged', pr: { ...PR, state: 'merged', reviewState: 'approved' } } }, sentence: 'Merged', button: 'Close out' },
];
const stateOf = (name: string) => STATES.find((state) => state.name === name)!;

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const issueOf = ({ seed }: State, id = 'PAN-1', title = TITLE): SeededIssue => {
  const { issue, ...rest } = seed as { issue?: object };
  return { id, title, issue: { description: DESCRIPTION, ...issue }, ...rest };
};

const STORY = [
  'I read the start of the app first.',
  'The project list is sorted before the last project is known.',
  'I wrote a test that shows the problem.',
  'The last project is now stored when you change it.',
  'The test passes.',
  'I checked it with a restart as well.',
  'I look at the settings page next.',
].map((text, index) => ({ id: `a${index}`, role: 'assistant', text, createdAt: minutesAgo(30 - index * 4), completedAt: minutesAgo(30 - index * 4) }));
const MESSAGES = { messages: STORY, workLog: [], streaming: false };

/** The event stream of a server that has these issues and sends nothing more. */
async function answerStream(page: Page, issues: SeededIssue[]): Promise<void> {
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown> | Array<Record<string, unknown>>;
      for (const frame of [parsed].flat()) {
        const reply = (body: object) => ws.send(JSON.stringify({ requestId: String(frame['id']), ...body }));
        if (frame['_tag'] === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        if (frame['_tag'] !== 'Request') continue;
        if (frame['tag'] === WS_METHODS.getSnapshot) reply({ _tag: 'Exit', exit: { _tag: 'Success', value: snapshotEntry(issues).data } });
        if (frame['tag'] === WS_METHODS.replayEvents) reply({ _tag: 'Exit', exit: { _tag: 'Success', value: [] } });
        if (frame['tag'] === WS_METHODS.subscribeConversationMessages) reply({ _tag: 'Chunk', values: [{ kind: 'messages', snapshot: true, ...MESSAGES }] });
      }
    });
  });
}

type Size = 'drawer' | 'page';
const urlOf = (size: Size, tab?: string) => (size === 'drawer' ? `/work/board?issue=PAN-1${tab ? `&tab=${tab}` : ''}` : `/command-deck/overdeck/PAN-1${tab ? `?tab=${tab}` : ''}`);

async function open(page: Page, url: string, issues: SeededIssue[], width: number): Promise<void> {
  await seedSimplePage(page, issues);
  await answerStream(page, issues);
  await page.route('**/api/agents/*/conversation?*', (route) => route.fulfill({ json: MESSAGES }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'overdeck', name: 'overdeck', path: '/home/dev/overdeck', githubRepo: 'acme/overdeck', issuePrefixes: ['PAN'] }] }));
  await page.route('**/api/backlog/issue-state?*', (route) => {
    const planned = issues[0]!.issue?.['hasPlan'] === true;
    const parked = issues[0]!.derived?.state === 'parked';
    return route.fulfill({ json: {
      issueId: 'PAN-1', gate: 'auto', planning: planned ? 'planned' : null, inSequence: true, constraint: null,
      state: { ready: true, planned, parked, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' },
    } });
  });
  await pollNeedsYouRoutes(page);
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/questions', (route) => route.fulfill({ json: { questions: [], endedIds: [] } }));
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
    localStorage.setItem('overdeck.ui.leftColumnCollapsed', 'true');
    localStorage.setItem('overdeck:bots-hint-seen', '1');
    sessionStorage.setItem('overdeck.logoSting.played', '1');
  });
  // The real transcripts of the machine would put its spending into the pictures.
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 0, agentCount: 1, activeCount: 1, stuckCount: 0, warningCount: 0 }, topSpenders: { agents: [], issues: [] } } }));
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  await page.goto(`${dashboard.baseUrl}${url}`, { waitUntil: 'domcontentloaded' });
}

const frame = (page: Page, size: Size): Locator => (size === 'drawer' ? page.getByTestId('issue-drawer') : page.locator('main'));
const band = (page: Page, size: Size): Locator => frame(page, size).getByTestId('issue-top-band');
const card = (root: Locator): Locator => root.getByTestId('question-card-subject');

/** The band, the message box and their controls end inside their frame, and nothing scrolls sideways. */
async function fits(page: Page, size: Size, name: string): Promise<void> {
  await expect.poll(() => frame(page, size).evaluate((root) => {
    const bounds = root.getBoundingClientRect();
    const found = [document.documentElement, root].filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => `${element.tagName} scrolls sideways`);
    for (const part of root.querySelectorAll('[data-testid="issue-top-band"], [data-testid="issue-message-dock"], [data-testid="issue-first-message"]')) {
      for (const element of [part, ...part.querySelectorAll('button, input, h3, p')]) {
        if (!element.checkVisibility({ visibilityProperty: true })) continue;
        const box = element.getBoundingClientRect();
        if (box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5) found.push(`"${element.textContent!.trim().slice(0, 40)}" is wider than its frame: ${box.left} to ${box.right} in ${bounds.left} to ${bounds.right}`);
      }
    }
    return found;
  }), { message: name }).toEqual([]);
}

/** The box that a person writes to the issue's session in, whole and inside the window. */
async function messageBox(page: Page, size: Size): Promise<void> {
  const box = frame(page, size).locator('[data-testid="issue-message-dock"] ~ * [contenteditable="true"]');
  await expect(box).toHaveCount(1);
  await expect(box).toBeInViewport({ ratio: 1 });
  expect(await box.evaluate((element) => element.contains(document.activeElement)), 'opening the issue leaves the focus where it was').toBe(false);
}

async function picture(page: Page, name: string, themes: readonly ('light' | 'dark')[]): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  for (const theme of themes) {
    await page.evaluate((dark) => {
      document.documentElement.classList.add('no-transitions');
      document.documentElement.classList.toggle('dark', dark);
    }, theme === 'dark');
    await page.screenshot({ path: path.join(PICTURES, `${name}-${theme}.png`), animations: 'disabled' });
  }
}

for (const state of STATES) {
  test(`${state.name}: the drawer and the page say the same at both widths`, async ({ page }) => {
    const said: string[] = [];
    for (const width of [1440, 390]) {
      for (const size of ['drawer', 'page'] as const) {
        const name = `${state.name}-${size}-${width}`;
        await open(page, urlOf(size, 'overview'), [issueOf(state)], width);
        await expect(band(page, size)).toBeVisible({ timeout: 30_000 });
        await expect(band(page, size).getByTestId('status-narrative')).toContainText(state.sentence);
        if (state.button) await expect(band(page, size).getByRole('button', { name: state.button })).toBeEnabled();
        if (state.name === 'question') await expect(card(band(page, size))).toBeVisible();
        else await expect(band(page, size).getByRole('button')).toHaveCount(state.button ? 1 : 0);
        said.push(await band(page, size).innerText());
        await expect(frame(page, size).getByTestId('drawer-details-issue-text')).toContainText(DESCRIPTION);
        await messageBox(page, size);
        await fits(page, size, name);
        // Every state once in both themes; the page and the narrow window where they look different.
        if (size === 'drawer' && width === 1440) await picture(page, name, ['light', 'dark']);
        else if (state.name === 'question' || state.name === 'working') await picture(page, name, [width === 390 ? 'dark' : 'light']);
      }
    }
    expect(new Set(said).size, said.join('\n---\n')).toBe(1);
  });
}

const FAILURE = 'The agent has a different question on its screen now.';
const popup = (page: Page) => page.getByRole('dialog').filter({ hasText: 'Which project should open first?' }).filter({ hasNot: page.getByTestId('question-card-subject') });

const toast = (page: Page) => page.locator('[data-sonner-toast]').filter({ hasText: 'is waiting on you' });

/** Every answer fails, as when the agent did not get it. Returns what the page sent. */
async function refuseAnswers(page: Page): Promise<unknown[]> {
  const sent: unknown[] = [];
  await page.route('**/api/agents/*/answer-question', (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true, deliveryOk: false, failure: FAILURE } });
  });
  return sent;
}

for (const width of [1440, 390]) {
  test(`a failed answer stays on the card of the drawer and of the top bar, at ${width} px`, async ({ page }) => {
    const sent = await refuseAnswers(page);
    await open(page, urlOf('drawer', 'overview'), [issueOf(stateOf('question'))], width);
    const inDrawer = card(band(page, 'drawer'));
    await expect(inDrawer).toBeVisible({ timeout: 30_000 });
    await expect(popup(page)).toHaveCount(0);
    await expect(toast(page)).toHaveCount(0);
    await inDrawer.getByRole('button', { name: /The last one/ }).click();
    await inDrawer.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(inDrawer.getByRole('alert')).toContainText(`Your answer did not arrive: ${FAILURE}`);
    expect(sent).toHaveLength(1);
    for (const dark of [false, true]) {
      await page.evaluate((on) => document.documentElement.classList.toggle('dark', on), dark);
      expect(await contrast(inDrawer.getByRole('alert')), dark ? 'dark' : 'light').toBeGreaterThanOrEqual(4.5);
    }
    await expect(popup(page)).toHaveCount(0);
    await fits(page, 'drawer', `failed-drawer-${width}`);
    await picture(page, `failed-answer-drawer-${width}`, ['light', 'dark']);

    await page.getByTestId('issue-drawer').getByRole('button', { name: 'Close issue drawer' }).click();
    await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
    await page.getByTestId('flywheel-needs-you-indicator').click();
    const panel = page.getByTestId('needs-you-panel');
    await expect(card(panel)).toBeVisible();
    await expect(card(panel).getByRole('alert')).toContainText(FAILURE);
    await expect(popup(page)).toHaveCount(0);
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await picture(page, `failed-answer-top-bar-${width}`, ['light', 'dark']);
  });

  test(`Short tells the story, and each tab has one message box, at ${width} px`, async ({ page }) => {
    for (const size of ['drawer', 'page'] as const) {
      await open(page, urlOf(size, 'short'), [issueOf(stateOf('working'))], width);
      const root = frame(page, size);
      await expect(root.getByTestId('work-story')).toContainText(STORY[0]!.text, { timeout: 30_000 });
      await expect(root.getByRole('tab', { name: 'Short' })).toHaveAttribute('aria-selected', 'true');
      await messageBox(page, size);
      await fits(page, size, `short-${size}-${width}`);
      await picture(page, `short-${size}-${width}`, [size === 'drawer' ? 'light' : 'dark']);
      for (const name of ['Overview', 'Conversation', 'Tasks', 'Plan', 'Changes', 'Activity', 'Discussion']) {
        await root.getByRole('tablist', { name: 'Issue sections' }).getByRole('tab', { name }).click();
        await expect(root.locator('[contenteditable="true"]'), name).toHaveCount(1);
        await expect(root.locator('[contenteditable="true"]'), name).toBeInViewport({ ratio: 1 });
        await fits(page, size, `${name} ${size} ${width}`);
      }
      await root.getByRole('tab', { name: 'Overview' }).click();
      const latest = root.getByTestId('drawer-details-latest');
      await expect(latest.getByTestId('work-story').locator('> *')).toHaveCount(5);
      await expect(latest.getByTestId('work-story').locator('> *').first()).toContainText(STORY.at(-1)!.text);
      await latest.getByRole('button', { name: 'The whole story' }).click();
      await expect(root.getByRole('tab', { name: 'Short' })).toHaveAttribute('aria-selected', 'true');
    }
  });
}

test('the question of another issue opens its window over the drawer of the first', async ({ page }) => {
  const other = { ...QUESTION, toolUseId: 'tu-2', questions: [{ ...QUESTION.questions[0]!, question: 'Which format has the download?' }] };
  const second = agent({ id: 'agent-pan-2', hasPendingQuestion: true, pendingInputCount: 1, pendingInputKinds: ['askUserQuestion'], pendingAskUserQuestion: other });
  await open(page, urlOf('drawer', 'overview'), [
    issueOf(stateOf('question')),
    issueOf({ ...stateOf('question'), seed: { ...stateOf('question').seed, agents: [second] } }, 'PAN-2', 'Show the size of a download'),
  ], 1440);
  await expect(card(band(page, 'drawer'))).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('dialog').filter({ hasText: 'Which format has the download?' })).toBeVisible();
  await expect(popup(page)).toHaveCount(0);
});

test('without a card on the page, the window of the question opens', async ({ page }) => {
  await open(page, '/work/list?issue=PAN-1&tab=overview', [issueOf(stateOf('question'))], 1440);
  await expect(card(band(page, 'drawer'))).toBeVisible({ timeout: 30_000 });
  await expect(popup(page)).toHaveCount(0);
  await page.getByTestId('issue-drawer').getByRole('button', { name: 'Close issue drawer' }).click();
  await expect(popup(page)).toBeVisible();
});

/** Another address without a new page load, so that what the page remembers stays. */
const goTo = (page: Page, url: string) => page.evaluate((to) => { history.pushState(null, '', to); dispatchEvent(new PopStateEvent('popstate')); }, url);

test('a question whose window was closed with Escape is still in its issue', async ({ page }) => {
  await open(page, '/work/list', [issueOf(stateOf('question'))], 1440);
  await expect(popup(page)).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Escape');
  await expect(popup(page)).toHaveCount(0);
  await goTo(page, '/work/list?issue=PAN-1&tab=overview');
  await expect(card(band(page, 'drawer')).getByRole('button', { name: /The last one/ })).toBeVisible();
  await expect(popup(page)).toHaveCount(0);
});

const LONG = {
  ...QUESTION,
  questions: [{
    ...QUESTION.questions[0]!,
    options: ['The last one', 'The first in the list', 'The newest', 'Ask every time'].map((label) => ({ label, description: 'It also says what happens to the projects that are open now, and what a restart changes for each of them.' })),
  }],
};

for (const size of ['drawer', 'page'] as const) {
  test(`with four explained choices at 390 px, the ${size} scrolls to the message box`, async ({ page }) => {
    const question = stateOf('question');
    await open(page, urlOf(size, 'overview'), [issueOf({ ...question, seed: { ...question.seed, agents: [{ ...asking, pendingAskUserQuestion: LONG }] } })], 390);
    await expect(card(band(page, size)).getByRole('button', { name: /Ask every time/ })).toBeAttached({ timeout: 30_000 });
    const box = frame(page, size).locator('[contenteditable="true"]');
    await expect(box).not.toBeInViewport({ ratio: 1 });
    // The wheel over the sentence, which no inner list scrolls: a person has to get there without the keyboard.
    await band(page, size).getByTestId('status-narrative').hover();
    await expect(async () => {
      await page.mouse.wheel(0, 400);
      await expect(box).toBeInViewport({ ratio: 1, timeout: 500 });
    }).toPass({ timeout: 10_000 });
    await box.click();
    await page.keyboard.type('One moment');
    await expect(box).toHaveText('One moment');
    await fits(page, size, `long-question-${size}-390`);
    await picture(page, `long-question-${size}-390`, ['light', 'dark']);
  });
}

test('a press and an answer say that they were sent, and the press goes out once', async ({ page }) => {
  const told: unknown[] = [];
  await page.route('**/api/agents/*/tell', (route) => {
    told.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/agents/*/answer-question', (route) => route.fulfill({ json: { success: true, deliveryOk: true } }));
  await open(page, urlOf('drawer', 'overview'), [issueOf(stateOf('changes-requested'))], 1440);
  await band(page, 'drawer').getByRole('button', { name: 'Tell the agent to fix them' }).dblclick({ timeout: 30_000 });
  await expect(band(page, 'drawer').getByText('Sent to the agent')).toBeVisible();
  await expect(band(page, 'drawer').getByRole('button')).toHaveCount(0);
  expect(told).toHaveLength(1);
  await picture(page, 'sent-to-the-agent-drawer-1440', ['light', 'dark']);

  // Closed and opened again, the drawer still knows it.
  await page.getByTestId('issue-drawer').getByRole('button', { name: 'Close issue drawer' }).click();
  await expect(page.getByTestId('issue-drawer')).toHaveCount(0);
  await goTo(page, urlOf('drawer', 'overview'));
  await expect(band(page, 'drawer').getByText('Sent to the agent')).toBeVisible();

  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route('**/api/agents/*/answer-question', (route) => route.fulfill({ json: { success: true, deliveryOk: true } }));
  await open(page, urlOf('drawer', 'overview'), [issueOf(stateOf('question'))], 1440);
  const inDrawer = card(band(page, 'drawer'));
  await inDrawer.getByRole('button', { name: /The last one/ }).click({ timeout: 30_000 });
  await inDrawer.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(band(page, 'drawer').getByTestId('status-narrative')).toHaveText('Your answer was sent');
  await expect(band(page, 'drawer')).not.toContainText('Work waits');
  await expect(band(page, 'drawer').getByRole('button')).toHaveCount(0);
  await picture(page, 'answer-sent-drawer-1440', ['light', 'dark']);
});
