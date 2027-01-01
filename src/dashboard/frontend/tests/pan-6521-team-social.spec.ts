/**
 * PAN-6521: team notes, the Team inbox and presence in a real browser — the teammate's `/team` page (the Team inbox
 * and one task's notes expanded from its queue row) and the host operator's Work drawer Team tab
 * (`/work/board?project=alpha&issue=PAN-12&tab=team`), at 390 px and 1440 px, light and dark, in the loading, empty,
 * populated, denied and host-unreachable states; keyboard-only reach of Post, Follow, Pin, Snooze, Show me to my team
 * and Mark all read; and no horizontal overflow anywhere.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live dashboard on
 * :3011) in a fresh browser context per page. Every team route (`/api/team/*`) and the session mint
 * (`/api/dashboard/session`) is intercepted with fixture bodies, so no account service, org or second machine is
 * needed. These checks prove rendering and keyboard reach only; the server rules are covered by the unit tests.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 * Set PAN_6521_SCREENSHOTS=<dir> to also save a screenshot of each populated combination.
 */

import path from 'node:path';
import { test, expect, type Browser, type Page, type Route } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(240_000);

const SCREENSHOT_DIR = process.env.PAN_6521_SCREENSHOTS;
const WIDTHS = [390, 1440] as const;
const THEMES = ['light', 'dark'] as const;
const STATES = ['loading', 'empty', 'populated', 'denied', 'unreachable'] as const;
type Width = (typeof WIDTHS)[number];
type Theme = (typeof THEMES)[number];
type State = (typeof STATES)[number];

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const MATE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECOND = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOTE_TEXT = '@octo-host the migration looks risky, can you check the rollback?';
const INBOX_ROUTE = /\/api\/team\/inbox(\?.*)?$/;
const NOTES_ROUTE = /\/api\/team\/projects\/alpha\/issues\/PAN-12\/notes$/;

const MEMBER = { kind: 'member', userId: MATE, login: 'octo-teammate' };
const OPERATOR = { kind: 'operator', login: 'octo-host' };

function notesBody(principal: unknown, notes: unknown[]) {
  return {
    projectKey: 'alpha',
    issueId: 'PAN-12',
    title: 'Add the billing column to users',
    principal,
    canPost: true,
    notes,
    subscription: { following: false, pinned: false, snoozedUntil: null },
    viewers: notes.length > 0 ? [{ principal: { kind: 'member', userId: SECOND, login: 'octo-second' }, lastSeenAt: new Date(NOW).toISOString() }] : [],
    presenceOptIn: true,
  };
}

const NOTES = [{
  id: '00000000-0000-4000-8000-000000000001',
  author: { kind: 'member', userId: MATE, login: 'octo-teammate' },
  body: NOTE_TEXT,
  mentions: [{ key: 'operator', login: 'octo-host' }],
  createdAt: new Date(NOW).toISOString(),
}];

function inboxBody(principal: unknown, populated: boolean) {
  return {
    principal,
    presenceOptIn: false,
    unread: populated ? 1 : 0,
    notifications: populated
      ? [
          {
            id: 'n-1', noteId: NOTES[0]!.id, reason: 'mention', createdAt: new Date(NOW).toISOString(), readAt: null, hidden: false,
            projectKey: 'alpha', issueId: 'PAN-12', title: 'Add the billing column to users', author: { kind: 'member', userId: SECOND, login: 'octo-second' },
            preview: '@octo-teammate can you look at the rollback plan before Friday?',
          },
          { id: 'n-2', reason: 'follow', createdAt: new Date(NOW).toISOString(), readAt: null, hidden: true },
        ]
      : [],
    pinned: populated ? [{ projectKey: 'alpha', issueId: 'PAN-13', title: 'Tidy the migration notes', pinnedAt: new Date(NOW).toISOString() }] : [],
    snoozed: [],
  };
}

function memberQueue() {
  return {
    projectKey: 'alpha',
    principal: MEMBER,
    role: 'editor',
    canAnswer: true,
    generatedAt: new Date(NOW).toISOString(),
    messages: [],
    assignees: [],
    tasks: [{ issueId: 'PAN-12', title: 'Add the billing column to users', state: 'In Progress', owner: null, ownerRevision: 0, ownerStatus: null, agents: [], decisions: [] }],
  };
}

/**
 * How a read answers in each state. `unreachable` answers once, then fails like a host that went
 * away; `onFirstFailure` (PAN-7016) fires right before that first 503 is fulfilled.
 */
function readHandler(state: State, body: unknown, onFirstFailure?: () => void): (route: Route) => Promise<void> | void {
  let served = 0;
  return (route) => {
    if (route.request().method() !== 'GET') return route.fulfill({ json: { ok: true } });
    served += 1;
    switch (state) {
      case 'loading':
        return; // never answered: the panel stays in its loading state
      case 'denied':
        return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      case 'unreachable':
        if (served === 2) onFirstFailure?.();
        return served === 1 ? route.fulfill({ json: body }) : route.fulfill({ status: 503, json: { error: 'team-unavailable', code: 'team-unavailable' } });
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
  }, theme);
  await page.route('**/api/dashboard/session', (route) => route.fulfill({ json: { csrfToken: 'pan-6521-csrf' } }));
  await page.route('**/api/team/projects/alpha/presence', (route) =>
    route.fulfill({ json: { published: true, peers: [{ principal: { kind: 'member', userId: SECOND, login: 'octo-second' }, issueIds: ['PAN-12'], lastSeenAt: new Date(NOW).toISOString() }] } }));
  await page.route('**/api/team/projects/alpha/issues/PAN-12/subscription', (route) => route.fulfill({ json: { subscription: { following: true, pinned: false, snoozedUntil: null } } }));
  await page.route('**/api/team/inbox/read', (route) => route.fulfill({ json: { unread: 0 } }));
  await page.route('**/api/team/preferences', (route) => route.fulfill({ json: { presenceOptIn: true } }));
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

/** Press Tab until the focused element has `name` (its aria-label, its label's text, or its text); fails after `max` presses. */
async function tabTo(page: Page, name: string, max = 120): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return '';
      const label = el.getAttribute('aria-label');
      if (label) return label;
      if (el.tagName === 'INPUT') return (el.closest('label')?.textContent ?? '').trim();
      return (el.textContent ?? '').trim();
    });
    if (focused === name) return;
  }
  throw new Error(`Tab never reached "${name}"`);
}

// ---------------------------------------------------------------------------------------------------------------
// The teammate's /team page
// ---------------------------------------------------------------------------------------------------------------

async function openMemberPage(browser: Browser, width: Width, theme: Theme, state: State) {
  const opened = await newPage(browser, width, theme);
  const { page } = opened;
  let resolveNotesFailed = (): void => {};
  let resolveInboxFailed = (): void => {};
  const notesFailed = new Promise<void>((resolve) => { resolveNotesFailed = resolve; });
  const inboxFailed = new Promise<void>((resolve) => { resolveInboxFailed = resolve; });
  await page.route('**/api/team/me', (route) => route.fulfill({ json: { principal: { kind: 'member', login: 'octo-teammate', orgId: 'org-1' }, projects: [{ projectKey: 'alpha', name: 'Alpha', role: 'editor' }] } }));
  await page.route('**/api/team/projects/alpha/queue', (route) => route.fulfill({ json: memberQueue() }));
  await page.route(INBOX_ROUTE, readHandler(state, inboxBody(MEMBER, state !== 'empty'), resolveInboxFailed));
  await page.route(NOTES_ROUTE, readHandler(state, notesBody(MEMBER, state === 'empty' ? [] : NOTES), resolveNotesFailed));
  await page.goto(`${dashboard.baseUrl}/team`);
  await expect(page.getByRole('heading', { name: 'Alpha' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Notes', exact: true }).click();
  return { ...opened, unreachable: Promise.all([notesFailed, inboxFailed]) };
}

async function expectMemberState(page: Page, state: State, unreachable: Promise<unknown>): Promise<void> {
  switch (state) {
    case 'loading':
      await expect(page.getByText('Loading your inbox…')).toBeVisible();
      await expect(page.getByText('Loading notes…')).toBeVisible();
      break;
    case 'empty':
      await expect(page.getByText('No notifications.')).toBeVisible();
      await expect(page.getByText('No notes yet.')).toBeVisible();
      break;
    case 'populated':
      await expect(page.getByText('@octo-teammate can you look at the rollback plan before Friday?')).toBeVisible();
      await expect(page.getByText('A note in a project you can no longer read.')).toBeVisible();
      await expect(page.getByText('the migration looks risky, can you check the rollback?', { exact: false })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Open notes' })).toBeVisible();
      break;
    case 'denied':
      await expect(page.getByText('This access was revoked. Ask the host for a new link.')).toBeVisible();
      await expect(page.getByText("You do not have access to this project's notes.")).toBeVisible();
      break;
    case 'unreachable':
      await expect(page.getByText('the migration looks risky, can you check the rollback?', { exact: false })).toBeVisible();
      await unreachable;
      await expect(page.getByRole('status').filter({ hasText: 'Showing notes from' })).toContainText('The host is unreachable.');
      await expect(page.getByRole('status').filter({ hasText: 'Showing your inbox from' })).toContainText('The host is unreachable.');
      for (const name of ['Post', 'Follow', 'Pin', 'Mark all read']) await expect(page.getByRole('button', { name, exact: true })).toBeDisabled();
      await expect(page.getByLabel('Snooze')).toBeDisabled();
      break;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The host operator's Work drawer Team tab
// ---------------------------------------------------------------------------------------------------------------

function buildSnapshot(): DashboardSnapshot {
  return {
    sequence: 1,
    timestamp: new Date(NOW).toISOString(),
    specialists: [],
    backendPanes: [],
    derivedIssueStates: [{ issueId: 'PAN-12', state: 'in-review' }],
    issues: [{
      id: 'PAN-12',
      identifier: 'PAN-12',
      title: 'Add the billing column to users',
      status: 'In Review',
      state: 'in_review',
      priority: 3,
      labels: [],
      url: 'https://example.com/PAN-12',
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    }],
    agents: [],
  } as unknown as DashboardSnapshot;
}

async function openDrawerTeamTab(browser: Browser, width: Width, theme: Theme, state: State) {
  const opened = await newPage(browser, width, theme);
  const { page } = opened;
  let resolveNotesFailed = (): void => {};
  const notesFailed = new Promise<void>((resolve) => { resolveNotesFailed = resolve; });
  const cacheEntry = { data: buildSnapshot(), timestamp: new Date(NOW).toISOString() };
  await page.addInitScript((entry) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry));
    localStorage.setItem('overdeck:ui-mode', 'advanced');
  }, cacheEntry);
  await page.route('**/api/registered-projects', (route) => route.fulfill({ json: [{ key: 'alpha', name: 'alpha', path: '/srv/alpha', linearTeam: 'PAN' }] }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/team/me', (route) => route.fulfill({ json: { principal: OPERATOR, projects: [{ projectKey: 'alpha', name: 'alpha', role: 'operator' }] } }));
  await page.route(NOTES_ROUTE, readHandler(state, notesBody(OPERATOR, state === 'empty' ? [] : NOTES), resolveNotesFailed));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/work/board?project=alpha&issue=PAN-12&tab=team`);
  await expect(page.getByTestId('drawer-tab-team')).toBeVisible({ timeout: 30_000 });
  return { ...opened, unreachable: notesFailed };
}

async function expectDrawerState(page: Page, state: State, unreachable: Promise<unknown>): Promise<void> {
  const panel = page.locator('[data-section="Team tab"]');
  switch (state) {
    case 'loading':
      await expect(panel.getByText('Loading notes…')).toBeVisible();
      break;
    case 'empty':
      await expect(panel.getByText('No notes yet.')).toBeVisible();
      await expect(panel.getByText('Notes are for people. Agents never read them.')).toBeVisible();
      break;
    case 'populated':
      await expect(panel.getByText('the migration looks risky, can you check the rollback?', { exact: false })).toBeVisible();
      await expect(panel.getByText('Here now: @octo-second')).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Post' })).toBeVisible();
      break;
    case 'denied':
      await expect(panel.getByRole('alert')).toHaveText("You do not have access to this project's notes.");
      break;
    case 'unreachable':
      await expect(panel.getByText('the migration looks risky, can you check the rollback?', { exact: false })).toBeVisible();
      await unreachable;
      await expect(panel.getByRole('status')).toContainText('The host is unreachable.');
      for (const name of ['Post', 'Follow', 'Pin']) await expect(panel.getByRole('button', { name, exact: true })).toBeDisabled();
      await expect(panel.getByLabel('Snooze')).toBeDisabled();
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

test.describe('PAN-6521 /team inbox and task notes', () => {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      test(`renders every state at ${width} px in ${theme} without horizontal overflow`, async ({ browser }) => {
        for (const state of STATES) {
          const { page, close, unreachable } = await openMemberPage(browser, width, theme, state);
          await expectMemberState(page, state, unreachable);
          await expectTheme(page, theme);
          await expectNoOverflow(page);
          if (state === 'populated') await screenshot(page, `team-social-${width}-${theme}`);
          await close();
        }
      });
    }
  }

  test('Tab alone reaches Show me to my team, Mark all read, Follow, Pin, Snooze and Post', async ({ browser }) => {
    const { page, close, unreachable } = await openMemberPage(browser, 1440, 'light', 'populated');
    await expectMemberState(page, 'populated', unreachable);
    await page.locator('body').focus();
    await tabTo(page, 'Show me to my team');
    await tabTo(page, 'Mark all read');
    await tabTo(page, 'Follow');
    await tabTo(page, 'Pin');
    await tabTo(page, 'Snooze');
    await tabTo(page, 'Note');
    await page.keyboard.type('Looks good to me.');
    await tabTo(page, 'Post');
    await close();
  });
});

test.describe('PAN-6521 Work drawer Team tab', () => {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      test(`renders every state at ${width} px in ${theme} without horizontal overflow`, async ({ browser }) => {
        for (const state of STATES) {
          const { page, close, unreachable } = await openDrawerTeamTab(browser, width, theme, state);
          await expectDrawerState(page, state, unreachable);
          await expectTheme(page, theme);
          await expectNoOverflow(page);
          if (state === 'populated') await screenshot(page, `team-tab-${width}-${theme}`);
          await close();
        }
      });
    }
  }

  test('Tab alone reaches Follow, Pin, Snooze and Post', async ({ browser }) => {
    const { page, close, unreachable } = await openDrawerTeamTab(browser, 1440, 'light', 'populated');
    await expectDrawerState(page, 'populated', unreachable);
    await page.getByTestId('drawer-tab-team').focus();
    await tabTo(page, 'Follow');
    await tabTo(page, 'Pin');
    await tabTo(page, 'Snooze');
    await tabTo(page, 'Note');
    await page.keyboard.type('Checked the rollback.');
    await tabTo(page, 'Post');
    await close();
  });
});
