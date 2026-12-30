/**
 * PAN-7978: every row of the state × control table (docs/ISSUE-VIEW.md) in a real browser. Each row is one page load,
 * checked at three widths in all eight themes, light and dark: the right controls, text that can be read, no sideways
 * scroll, no control cut off, and a Tab order that shows where it is.
 *
 * On an isolated dashboard, with a seeded store. `npm run build` first.
 * Screenshots go to `SIMPLE_ISSUE_SCREENSHOTS`, when that is set.
 */
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { DESIGN_LANGUAGES } from '@overdeck/contracts';
import { contrastOf } from './fixtures/contrast.js';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollStatusRoutes } from './fixtures/page-status.js';
import { minutesAgo, seedSimplePage, simplePage, type SeededIssue } from './fixtures/simple-issue.js';

test.setTimeout(120_000);

const WIDTHS = [390, 736, 1440] as const;
const THEMES = Object.keys(DESIGN_LANGUAGES);

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

/** `(off)` marks a disabled control. */
const TOP = ['My work', 'Simple', 'Advanced'];
const END = ['Advanced — the machinery behind this task', 'Get help'];
const FEED = ['See the full instructions it was given', 'Read more'];
const BOX = ['Message to the agent', 'Send (off)'];
/** The feed of a running agent comes over the event stream, which is closed here; a stopped one's is read once. */
const TALK = [...FEED, ...BOX];

const PR = { url: 'https://github.com/acme/demo/pull/9', number: 9, state: 'open', reviewState: 'approved', checks: 'green', mergeable: true };
const agent = (over: object = {}) => ({ id: 'agent-pan-1', ...over });
const stopped = [agent({ status: 'stopped' })];
const planner = (status: string) => ({ id: 'planning-pan-1', role: 'plan', status });
const QUESTION = {
  toolUseId: 'tu-1',
  askedAt: minutesAgo(3),
  questions: [{ question: 'Which project should open first?', context: 'Both are open now.', options: [{ label: 'The last one', description: 'As it was before.' }, { label: 'The first in the list' }] }],
};

interface Row {
  name: string;
  seed: Record<string, unknown>;
  title: string;
  /** The lit step of the track; `null` when none is, `undefined` when there is no track. */
  step: string | null | undefined;
  /** What the page offers between the mode switch and Advanced. */
  controls: string[];
  text?: string;
}

const at = minutesAgo(1);
const inProgress = { issue: { state: 'in_progress' } };
const ROWS: Row[] = [
  { name: 'not started', seed: { derived: { state: 'backlog' } }, title: 'Not started', step: null, controls: ['Plan and start…'] },
  { name: 'preparing', seed: { derived: { state: 'backlog', start: { phase: 'preparing', step: 'plan', at } } }, title: 'Getting ready', step: 'Started', controls: [] },
  { name: 'start failed', seed: { issue: { hasPlan: true }, derived: { state: 'planned', start: { phase: 'failed', step: 'work', at, reason: 'Workspace creation failed: git worktree add exited with 128' } } }, title: 'The start failed', step: null, controls: ['Start again', 'Read the report'], text: 'Overdeck could not prepare the code.' },
  { name: 'planning', seed: { agents: [planner('running')], derived: { state: 'working', plan: 'planning' } }, title: 'Planning', step: 'Started', controls: BOX },
  { name: 'plan ready', seed: { issue: { hasPlan: true }, derived: { state: 'planned' } }, title: 'Planned, not started', step: 'Started', controls: ['Start work'] },
  { name: 'plan on its branch only', seed: { ...inProgress, derived: { state: 'planned' } }, title: 'Planned, not started', step: 'Started', controls: ['Start work'] },
  { name: 'plan ready with its planner', seed: { issue: { hasPlan: true }, agents: [planner('stopped')], derived: { state: 'planned' } }, title: 'Planned, not started', step: 'Started', controls: ['Start work', ...TALK] },
  { name: 'working', seed: { ...inProgress, agents: [agent()], derived: { state: 'working' } }, title: 'Building', step: 'Writing code', controls: ['Tell the agent something', ...BOX], text: 'Nothing needs you.' },
  { name: 'paused', seed: { ...inProgress, agents: stopped, derived: { state: 'working' } }, title: 'Building', step: 'Writing code', controls: TALK, text: 'A message wakes it up.' },
  { name: 'paused, with its plan', seed: { issue: { state: 'in_progress', hasPlan: true }, agents: [planner('stopped'), ...stopped], derived: { state: 'working' } }, title: 'Building', step: 'Writing code', controls: ['Plan', 'Work', ...TALK] },
  { name: 'question with options', seed: { ...inProgress, agents: [agent({ pendingInputCount: 1, pendingAskUserQuestion: QUESTION })], derived: { state: 'working' } }, title: 'It has a question for you', step: 'Writing code', controls: ['The last one', 'The first in the list', 'Your answer', 'Send answer (off)'] },
  { name: 'question on the screen', seed: { ...inProgress, agents: [agent({ hasPendingQuestion: true, pendingInputCount: 1 })], derived: { state: 'working' } }, title: 'Building', step: 'Writing code', controls: ['Answer', 'Your answer', 'Send (off)'], text: "Here's what it's showing on its screen:" },
  { name: 'permission prompt', seed: { ...inProgress, agents: [agent({ hasPendingQuestion: true, pendingQuestionReason: 'tool_permission', pendingInputCount: 1, pendingInputKinds: ['permissionRequest'] })], derived: { state: 'working' } }, title: 'It needs your permission to continue', step: 'Writing code', controls: ['Answer in the terminal', ...BOX] },
  { name: 'stuck', seed: { ...inProgress, agents: [agent()], derived: { state: 'working', attention: 'stuck' } }, title: 'Building', step: 'Writing code', controls: ['Get it unstuck', ...BOX] },
  { name: 'stuck without an agent', seed: { ...inProgress, derived: { state: 'working', attention: 'stuck' } }, title: 'Building', step: 'Writing code', controls: [], text: 'no agent is there' },
  { name: 'checking, with two agents', seed: { ...inProgress, agents: [...stopped, agent({ id: 'agent-pan-1-review', role: 'review', status: 'stopped' })], derived: { state: 'in-review', pr: { ...PR, reviewState: 'none' } } }, title: 'In review', step: 'Checking', controls: ['Work', 'Review', ...TALK] },
  { name: 'changes requested', seed: { ...inProgress, agents: stopped, derived: { state: 'changes-requested', pr: PR } }, title: 'Changes requested', step: 'Checking', controls: ['Tell the agent to fix them', ...TALK] },
  { name: 'ready to merge', seed: { ...inProgress, agents: stopped, derived: { state: 'ready', pr: PR } }, title: 'Approved, waits for the merge', step: 'Ready', controls: ['Merge to main', 'See what changed', ...TALK] },
  { name: 'merged', seed: { ...inProgress, agents: stopped, derived: { state: 'merged', pr: { ...PR, state: 'merged' } } }, title: 'Merged', step: null, controls: ['See what changed', ...FEED] },
  { name: 'canceled', seed: { issue: { state: 'canceled' }, derived: { state: 'closed' } }, title: 'Closed', step: null, controls: [] },
  { name: 'parked', seed: { issue: { labels: ['parked'] }, derived: { state: 'parked' } }, title: 'Parked', step: null, controls: ['Plan and start…'] },
  { name: 'vetoed', seed: { issue: { labels: ['vetoed'] }, derived: { state: 'backlog' } }, title: 'Not started', step: null, controls: [], text: 'It was decided not to build this.' },
  { name: 'planned and vetoed', seed: { issue: { hasPlan: true, labels: ['vetoed'] }, derived: { state: 'planned' } }, title: 'Planned, not started', step: null, controls: [], text: 'It was decided not to build this.' },
  { name: 'epic', seed: { issue: { labels: ['epic'] }, derived: { state: 'backlog' } }, title: 'Not started', step: null, controls: [], text: 'This is a group of tasks.' },
];

/** In the page: the controls of the simple issue page, in reading order. */
function controlsOf(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-component="simple-issue-page"] :is(button, a[href], input, summary)')]
    .filter((control) => control.checkVisibility({ visibilityProperty: true }))
    .map((control) => window.__simple.name(control) + ((control as HTMLButtonElement).disabled ? ' (off)' : ''));
}

declare global {
  interface Window {
    __simple: { name: (control: Element) => string; contrastOf: (element: Element) => number };
  }
}

/** Every text, control and scroll box of the page in all 16 looks, for the present width. What is wrong, in words. */
function faultsOf(themes: string[]): string[] {
  const root = document.querySelector<HTMLElement>('[data-component="simple-issue-page"]')!;
  const html = document.documentElement;
  const before = { theme: html.dataset.theme, className: html.className };
  html.classList.add('no-transitions');
  const faults = new Set<string>();
  const visible = [...root.querySelectorAll<HTMLElement>('*')].filter((element) => element.checkVisibility({ visibilityProperty: true }));
  const texts = visible.filter((element) => [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim()));
  for (const theme of themes) {
    for (const mode of ['light', 'dark']) {
      html.dataset.theme = theme;
      html.classList.toggle('dark', mode === 'dark');
      const look = `${theme} ${mode}`;
      for (const element of texts) {
        for (let node: Element | null = element; node && node !== root; node = node.parentElement) {
          if (Number(getComputedStyle(node).opacity) < 1) faults.add(`${look}: "${element.textContent!.trim().slice(0, 30)}" is faded`);
        }
        const ratio = window.__simple.contrastOf(element);
        if (ratio < 4.5) faults.add(`${look}: ${ratio.toFixed(2)} "${element.textContent!.trim().slice(0, 30)}" .${element.className}`);
      }
      if (html.scrollWidth > html.clientWidth || root.scrollWidth > root.clientWidth) faults.add(`${look}: scrolls sideways`);
      const page = root.getBoundingClientRect();
      for (const control of visible.filter((element) => element.matches('button, a[href], input, summary'))) {
        const box = control.getBoundingClientRect();
        if (box.left < page.left || box.right > page.right + 0.5 || (!control.matches('input') && (control.scrollWidth > control.clientWidth + 1 || control.scrollHeight > control.clientHeight + 1) && getComputedStyle(control).display !== 'inline')) {
          faults.add(`${look}: "${window.__simple.name(control)}" is cut off`);
        }
      }
    }
  }
  html.dataset.theme = before.theme ?? '';
  if (before.theme === undefined) delete html.dataset.theme;
  html.className = before.className;
  return [...faults];
}

async function check(page: Page, name: string, controls: string[]): Promise<void> {
  await page.evaluate(`window.__simple = {
    contrastOf: ${contrastOf.toString()},
    name: (control) => (control.getAttribute('aria-label') || control.labels?.[0]?.innerText.trim().split('\\n')[0] || control.textContent).replace('▸', '').trim(),
  }`);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(controlsOf), { message: `controls at ${width} px` }).toEqual(controls);
    expect(await page.evaluate(faultsOf, THEMES), `at ${width} px`).toEqual([]);
    const folder = process.env['SIMPLE_ISSUE_SCREENSHOTS'];
    if (folder) await page.screenshot({ path: join(folder, `${name.replaceAll(/\W+/g, '-')}-${width}.png`), animations: 'disabled' });
  }
}

/** Tab from the first control to the last: the enabled ones, in reading order, each with a mark that shows the focus. */
async function checkTabOrder(page: Page, controls: string[]): Promise<void> {
  const enabled = controls.filter((name) => !name.endsWith('(off)'));
  await simplePage(page).getByRole('button', { name: 'My work', exact: true }).focus();
  const reached: string[] = [];
  const unmarked: string[] = [];
  for (let i = 0; i < enabled.length; i += 1) {
    const { name, marked } = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement;
      const look = () => [element, element.parentElement!].map((node) => {
        const { outline, boxShadow, borderColor } = getComputedStyle(node);
        return `${outline}|${boxShadow}|${borderColor}`;
      }).join();
      const html = document.documentElement;
      html.classList.add('no-transitions');
      const focused = look();
      element.blur();
      const plain = look();
      // Keep the way of the keyboard: `focusVisible` shows the ring again.
      element.focus({ focusVisible: true } as FocusOptions);
      html.classList.remove('no-transitions');
      return { name: window.__simple.name(element), marked: focused !== plain };
    });
    reached.push(name);
    if (!marked) unmarked.push(name);
    await page.keyboard.press('Tab');
  }
  expect(reached).toEqual(enabled);
  expect(unmarked, 'no visible focus').toEqual([]);
}

for (const row of ROWS) {
  test(row.name, async ({ page }) => {
    await seedSimplePage(page, [{ id: 'PAN-1', ...row.seed } as SeededIssue]);
    await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
    const root = simplePage(page);
    await expect(root.locator(':not([role="list"] *)').getByText(row.title, { exact: true }).last()).toBeVisible({ timeout: 30_000 });
    if (row.text) await expect(root.getByText(row.text)).toBeVisible();
    const lit = root.locator('[aria-current="step"]');
    if (row.step) await expect(lit).toContainText(row.step);
    else await expect(lit).toHaveCount(0);
    const controls = [...TOP, ...row.controls, ...END];
    await check(page, row.name, controls);
    // The options of a question are one stop: the arrow keys go through them.
    await checkTabOrder(page, controls.filter((name) => name !== 'The first in the list'));
  });
}

test('waits for other tasks', async ({ page }) => {
  await seedSimplePage(page, [{ id: 'PAN-1', derived: { state: 'backlog' } }]);
  await page.route('**/api/backlog/issue-state?*', (route) => route.fulfill({ json: {
    issueId: 'PAN-1', gate: 'auto', planning: null, inSequence: true, constraint: { kind: 'blocked-by', blockers: ['PAN-7', 'PAN-8'] },
    state: { ready: true, planned: false, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, gate: 'auto' },
  } }));
  await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
  await expect(simplePage(page).getByText('It waits until this is finished:')).toBeVisible({ timeout: 30_000 });
  await check(page, 'blocked', [...TOP, 'PAN-7', 'PAN-8', ...END]);
});

test('the server cannot be reached', async ({ page }) => {
  await seedSimplePage(page, [{ id: 'PAN-1', ...inProgress, agents: [agent()], derived: { state: 'working', attention: 'stuck' } } as SeededIssue]);
  await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
  const box = simplePage(page).getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Use the blue one', { timeout: 30_000 });
  await page.route(/\/api\/(health|version)/, (route) => route.abort());
  await expect(box).toBeDisabled({ timeout: 45_000 });
  await expect(box).toHaveValue('Use the blue one');
  await expect(simplePage(page).getByText("Can't reach the Overdeck server").first()).toBeVisible();
  await check(page, 'unreachable', [...TOP, 'Get it unstuck (off)', 'Message to the agent (off)', 'Send (off)', ...END]);
});

test('no answer, then loading', async ({ page }) => {
  await seedSimplePage(page, []);
  let down = true;
  await page.route(/\/api\/(health|version)/, (route) => (down ? route.abort() : route.fallback()));
  await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
  await expect(simplePage(page).getByRole('heading', { name: 'Overdeck does not answer' })).toBeVisible({ timeout: 45_000 });
  await check(page, 'no-answer', TOP);
  down = false;
  await expect(simplePage(page).getByRole('heading', { name: 'Loading…' })).toBeVisible({ timeout: 45_000 });
  await check(page, 'loading', TOP);
  await expect(simplePage(page).getByRole('list')).toHaveCount(0);
});

test('a task that is not there', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('overdeck:ui-mode', 'simple'));
  await pollStatusRoutes(page);
  await page.goto(`${dashboard.baseUrl}/issues/PAN-404`, { waitUntil: 'domcontentloaded' });
  await expect(simplePage(page).getByRole('heading', { name: "Can't find that task" })).toBeVisible({ timeout: 45_000 });
  await check(page, 'not-found', [...TOP, 'Back to My work']);
  await checkTabOrder(page, [...TOP, 'Back to My work']);
  await simplePage(page).getByRole('button', { name: 'Back to My work' }).press('Enter');
  await expect(page.locator('[data-component="simple-home-page"]')).toBeVisible();
});

test('a question is answered with the keyboard only', async ({ page }) => {
  await seedSimplePage(page, [{ id: 'PAN-1', ...inProgress, agents: [agent({ pendingInputCount: 1, pendingAskUserQuestion: QUESTION })], derived: { state: 'working' } } as SeededIssue]);
  const answers: unknown[] = [];
  await page.route('**/api/agents/agent-pan-1/**', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    answers.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await page.goto(`${dashboard.baseUrl}/issues/PAN-1`, { waitUntil: 'domcontentloaded' });
  const options = simplePage(page).getByRole('radiogroup', { name: 'Which project should open first?' });
  await expect(options.getByRole('radio')).toHaveCount(2, { timeout: 30_000 });
  await options.getByRole('radio').first().focus();
  await page.keyboard.press('Space');
  await expect(options.getByRole('radio', { name: /The last one/ })).toBeChecked();
  await page.keyboard.press('ArrowDown');
  await expect(options.getByRole('radio', { name: /The first in the list/ })).toBeChecked();
  await expect(options.getByRole('radio', { name: /The first in the list/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(simplePage(page).getByRole('textbox', { name: 'Your answer' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(simplePage(page).getByText('Answer sent')).toBeVisible();
  expect(JSON.stringify(answers)).toContain('The first in the list');
});
