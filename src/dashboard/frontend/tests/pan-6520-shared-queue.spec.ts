/**
 * PAN-6520: the shared queue in a real browser — the teammate's `/team` page (MemberQueue) and the host operator's
 * Team dialog Shared queue panel, at 390 px and 1440 px, light and dark, in the loading, empty, populated, denied
 * and host-unreachable states; keyboard-only reach of Send, Claim, Release, Take and Assign to; and no horizontal
 * overflow anywhere.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live dashboard on
 * :3011) in a fresh browser context per page. Every team route (`/api/team/*`, `/api/projects/*\/team*`) and the
 * session mint (`/api/dashboard/session`) is intercepted with fixture bodies, so no account service, org or second
 * machine is needed. A live two-account check is out of scope here (PRD "Browser verification").
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Set PAN_6520_SCREENSHOTS=<dir> to also save a screenshot of each populated combination.
 */

import path from 'node:path';
import { test, expect, type Browser, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(180_000);

const SCREENSHOT_DIR = process.env.PAN_6520_SCREENSHOTS;
const WIDTHS = [390, 1440] as const;
const THEMES = ['light', 'dark'] as const;
const STATES = ['loading', 'empty', 'populated', 'denied', 'unreachable'] as const;
type Width = (typeof WIDTHS)[number];
type Theme = (typeof THEMES)[number];
type State = (typeof STATES)[number];

const MATE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECOND = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const DECISION = {
  decisionId: 'toolu_12',
  agentId: 'agent-pan-12',
  kind: 'question',
  askedAt: '2026-12-14T08:00:00.000Z',
  questions: [{
    question: 'Apply the migration now?',
    header: 'Migration',
    context: 'The users table gains one nullable column.',
    multiSelect: false,
    options: [{ label: 'Yes', description: 'Apply it on the next deploy' }, { label: 'No', description: 'Wait for the review' }],
  }],
};

function task(issueId: string, title: string, overrides: Record<string, unknown> = {}) {
  return {
    issueId,
    title,
    state: 'In Progress',
    owner: null,
    ownerRevision: 0,
    ownerStatus: null,
    agents: [{ agentId: `agent-${issueId.toLowerCase()}`, role: 'work', status: 'running' }],
    decisions: [],
    ...overrides,
  };
}

/** PAN-7885: what the teammate asked for, one of it with a word that fits in no line. */
const MESSAGES = [
  { id: 'm-1', kind: 'answer', issueId: 'PAN-12', text: 'Yes', state: 'waits', status: "Your message waits for octo-host's approval. No model has read it." },
  { id: 'm-2', kind: 'message', issueId: 'PAN-13', text: `Please look at\n${'migration_'.repeat(30)}`, state: 'approved', status: 'Octo-host approved your message. Overdeck works on it now.' },
  { id: 'm-3', kind: 'start', issueId: 'PAN-14', text: 'Start PAN-14.', state: 'ended', status: 'Octo-host declined your message. They wrote: "After the release"' },
];

function memberQueue(tasks: unknown[]) {
  return {
    projectKey: 'alpha',
    principal: { kind: 'member', userId: MATE, login: 'octo-teammate' },
    role: 'editor',
    canAnswer: true,
    generatedAt: '2026-12-14T09:00:00.000Z',
    messages: tasks.length === 0 ? [] : MESSAGES,
    assignees: [],
    tasks,
  };
}

function operatorQueue(tasks: unknown[]) {
  return {
    projectKey: 'alpha',
    principal: { kind: 'operator', login: 'octo-host' },
    role: 'operator',
    canAnswer: true,
    generatedAt: '2026-12-14T09:00:00.000Z',
    messages: [],
    assignees: [{ userId: MATE, login: 'octo-teammate' }, { userId: SECOND, login: 'octo-second' }],
    tasks,
  };
}

const MEMBER_TASKS = [
  task('PAN-12', 'Add the billing column to users', { decisions: [DECISION] }),
  task('PAN-13', 'Tidy the migration notes', { owner: { kind: 'member', userId: MATE, login: 'octo-teammate' }, ownerRevision: 1, ownerStatus: 'active' }),
];

const OPERATOR_TASKS = [
  task('PAN-12', 'Add the billing column to users', { owner: { kind: 'member', userId: MATE, login: 'octo-teammate' }, ownerRevision: 1, ownerStatus: 'active', decisions: [DECISION] }),
  task('PAN-13', 'Tidy the migration notes'),
];

const SHARED_VIEW = {
  state: 'shared',
  org: { orgId: 'org-1', name: 'Platform' },
  project: { projectId: 'p-alpha', name: 'alpha' },
  me: { userId: 'u-host', orgRole: 'owner', access: 'owner' },
  members: [
    { userId: 'u-host', githubLogin: 'octo-host', orgRole: 'owner', joinedAt: 1, access: [{ scope: 'instance', projectId: null, role: 'owner' }] },
    { userId: MATE, githubLogin: 'octo-teammate', orgRole: 'member', joinedAt: 2, access: [{ scope: 'project', projectId: 'p-alpha', role: 'editor' }] },
  ],
  invitations: [],
  canManage: false,
};

/** PAN-6521: the Team inbox panel now shares /team and the Team dialog; an empty inbox keeps this spec's assertions as they were. */
const EMPTY_INBOX = { principal: { kind: 'operator', login: 'octo-host' }, presenceOptIn: false, unread: 0, notifications: [], pinned: [], snoozed: [] };

/** How the queue route answers in each state. `unreachable` answers once, then fails like a host that went away. */
function queueHandler(state: State, body: unknown, onFirstFailure?: () => void): (route: Route) => Promise<void> | void {
  let served = 0;
  return (route) => {
    served += 1;
    switch (state) {
      case 'loading':
        return; // never answered: the page stays in its loading state
      case 'denied':
        return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      case 'unreachable':
        if (served === 1) return route.fulfill({ json: body });
        if (served === 2) onFirstFailure?.();
        return route.fulfill({ status: 503, json: { error: 'team-unavailable', code: 'team-unavailable' } });
      default:
        return route.fulfill({ json: body });
    }
  };
}

async function newPage(browser: Browser, width: Width, theme: Theme): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } });
  const page = await context.newPage();
  await page.addInitScript((scheme) => {
    localStorage.setItem('overdeck.ui.theme', scheme);
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
  }, theme);
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'pan-6520-csrf' } }));
  await page.route(/\/api\/team\/inbox(\?.*)?$/, (route) => route.fulfill({ json: EMPTY_INBOX }));
  return { page, close: () => context.close() };
}

async function expectNoOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
}

async function expectTheme(page: Page, theme: Theme): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
}

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true, animations: 'disabled' });
}

/** Press Tab until the focused element has `name` (button text, or the label of a select); fails after `max` presses. */
async function tabTo(page: Page, name: string, max = 80): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return '';
      if (el.tagName === 'SELECT') return (el.closest('label')?.textContent ?? '').split('Choose')[0]!.trim();
      if (el.tagName === 'INPUT') return el.getAttribute('aria-label') ?? '';
      return (el.textContent ?? '').trim();
    });
    if (focused === name) return;
  }
  throw new Error(`Tab never reached "${name}"`);
}

async function openMemberPage(browser: Browser, width: Width, theme: Theme, state: State) {
  const opened = await newPage(browser, width, theme);
  const { page } = opened;
  let onFirstFailure!: () => void;
  const unreachable = new Promise<void>((resolve) => { onFirstFailure = resolve; });
  await page.route('**/api/team/me', (route) => route.fulfill({ json: { principal: { kind: 'member', login: 'octo-teammate', orgId: 'org-1' }, projects: [{ projectKey: 'alpha', name: 'Alpha', role: 'editor' }] } }));
  await page.route('**/api/team/projects/alpha/queue', queueHandler(state, memberQueue(state === 'empty' ? [] : MEMBER_TASKS), onFirstFailure));
  await page.route('**/api/team/projects/alpha/issues/*/*', (route) => route.fulfill({ json: { success: true } }));
  await page.goto(`${dashboard.baseUrl}/team`);
  await expect(page.getByRole('heading', { name: 'Alpha' })).toBeVisible({ timeout: 30_000 });
  return { ...opened, unreachable };
}

async function expectMemberState(page: Page, state: State, unreachable: Promise<void>): Promise<void> {
  switch (state) {
    case 'loading':
      await expect(page.getByText('Loading the queue…')).toBeVisible();
      break;
    case 'empty':
      await expect(page.getByText('No open work in this project.')).toBeVisible();
      break;
    case 'populated':
      await expect(page.getByText('Apply the migration now?')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Claim' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Release' })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Your messages' }).getByRole('listitem')).toHaveCount(3);
      break;
    case 'denied':
      await expect(page.getByRole('alert')).toHaveText('This access was revoked. Ask the host for a new link.');
      break;
    case 'unreachable':
      await expect(page.getByText('Apply the migration now?')).toBeVisible();
      await unreachable;
      await expect(page.getByRole('status')).toContainText('The host is unreachable.');
      for (const button of await page.getByRole('button').all()) await expect(button).toBeDisabled();
      break;
  }
}

async function openTeamDialog(browser: Browser, width: Width, theme: Theme, state: State) {
  const opened = await newPage(browser, width, theme);
  const { page } = opened;
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'advanced');
  });
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'alpha', name: 'alpha', path: '/srv/alpha' }] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/projects/alpha/team', (route) => route.fulfill({ json: SHARED_VIEW }));
  // The panel reads once (no polling), so its unreachable state is a first read the host cannot answer.
  const unreachable = (route: Route) => route.fulfill({ status: 503, json: { error: 'team-unavailable', code: 'team-unavailable' } });
  await page.route('**/api/team/projects/alpha/queue', state === 'unreachable' ? unreachable : queueHandler(state, operatorQueue(state === 'empty' ? [] : OPERATOR_TASKS)));
  await page.route('**/api/team/projects/alpha/issues/*/owner', (route) => route.fulfill({ json: { changed: true } }));
  await seedEmptySnapshot(page);
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/command-deck/alpha`);
  await page.getByRole('button', { name: 'Team' }).click({ timeout: 30_000 });
  await expect(page.getByRole('dialog', { name: 'Team · alpha' })).toBeVisible();
  await expect(page.getByText('Shared queue', { exact: true })).toBeVisible();
  return opened;
}

async function expectPanelState(page: Page, state: State): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'Team · alpha' });
  switch (state) {
    case 'loading':
      await expect(dialog.getByText('Loading the shared queue…')).toBeVisible();
      break;
    case 'empty':
      await expect(dialog.getByText('No open work in this project.')).toBeVisible();
      break;
    case 'populated':
      await expect(dialog.getByText('Add the billing column to users')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Take' }).first()).toBeVisible();
      await expect(dialog.getByText('Unowned')).toBeVisible();
      break;
    case 'denied':
    case 'unreachable':
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
      break;
  }
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6520 /team shared queue', () => {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      test(`renders every state at ${width} px in ${theme} without horizontal overflow`, async ({ browser }) => {
        for (const state of STATES) {
          const { page, close, unreachable } = await openMemberPage(browser, width, theme, state);
          await expectMemberState(page, state, unreachable);
          await expectTheme(page, theme);
          await expectNoOverflow(page);
          if (state === 'populated') await screenshot(page, `team-${width}-${theme}`);
          await close();
        }
      });
    }
  }

  test('Tab alone reaches the answer options, Send, Claim and Release', async ({ browser }) => {
    const { page, close, unreachable } = await openMemberPage(browser, 1440, 'light', 'populated');
    await expectMemberState(page, 'populated', unreachable);
    await page.locator('body').focus();
    await tabTo(page, 'Claim');
    await tabTo(page, 'Yes');
    await page.keyboard.press('Space');
    await tabTo(page, 'Send');
    await tabTo(page, 'Release');
    await close();
  });
});

test.describe('PAN-6520 Team dialog Shared queue panel', () => {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      test(`renders every state at ${width} px in ${theme} without horizontal overflow`, async ({ browser }) => {
        for (const state of STATES) {
          const { page, close } = await openTeamDialog(browser, width, theme, state);
          await expectPanelState(page, state);
          await expectTheme(page, theme);
          await expectNoOverflow(page);
          if (state === 'populated') await screenshot(page, `team-dialog-${width}-${theme}`);
          await close();
        }
      });
    }
  }

  test('Tab alone reaches Take and Assign to', async ({ browser }) => {
    const { page, close } = await openTeamDialog(browser, 1440, 'light', 'populated');
    await expectPanelState(page, 'populated');
    await page.getByRole('dialog', { name: 'Team · alpha' }).focus();
    await tabTo(page, 'Take');
    await tabTo(page, 'Assign to');
    await close();
  });
});
