/**
 * Settings → Anywhere → Integrations at phone and desktop widths, light and dark (PAN-6528 WI-9, FR-6).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live
 * dashboard on :3011). `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * `/api/anywhere/integrations**` is intercepted with inline fixtures (empty, signed out, offline,
 * denied, error, populated, and a member list), so the panel renders the same shapes every run
 * without overdeck.ai or Linear. Each fixture, width and theme is its own test with one page load.
 * Screenshots go to `test-results/pan-6528/` and are not committed.
 *
 * Each page seeds a snapshot cache and waits on the panel's `data-state` before reading its text
 * (PAN-7000).
 */

import path from 'node:path';
import { test, expect, type Browser, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const SHOT_DIR = path.join('test-results', 'pan-6528');
const PANEL = '[data-component="anywhere-integrations-panel"]';

type Theme = 'light' | 'dark';
const VIEWPORTS = {
  phone: { width: 390, height: 3200 },
  desktop: { width: 1440, height: 2200 },
} as const;
type Viewport = keyof typeof VIEWPORTS;
const PHONE_DEVICE = { hasTouch: true, isMobile: true } as const;

const NOW = Date.now();
const MINUTE = 60_000;

function install(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'linear',
    workspaceId: 'ws-acme',
    workspaceName: 'Acme Product Engineering',
    environmentId: 'env-this',
    status: 'active',
    installedAt: NOW - 3 * 24 * 60 * MINUTE,
    installer: { id: 'u-iris', name: 'Iris Installer' },
    allowlist: [
      { id: 'u-ann', name: 'Ann Lee' },
      { id: 'u-bob', name: 'Bob Stone' },
      { id: 'u-chen', name: 'Chen Wei-Lin Hargreaves-Montgomery' },
    ],
    target: { thisMachine: true, label: 'desk' },
    ...overrides,
  };
}

function request(index: number, overrides: Record<string, unknown> = {}) {
  return {
    at: NOW - (index + 1) * 7 * MINUTE,
    deliveryId: `d-${index}`,
    provider: 'linear',
    installationId: 'ws-acme',
    action: index % 2 === 0 ? 'created' : 'prompted',
    disposition: index % 2 === 0 ? 'dashboard' : 'run',
    actorId: ['u-ann', 'u-bob', 'u-iris', 'u-unknown-actor-id-0123456789', 'u-chen'][index % 5],
    subject: { tracker: 'linear', ref: `ENG-${100 + index}`, url: index === 3 ? null : `https://linear.app/acme/issue/ENG-${100 + index}` },
    ...overrides,
  };
}

function view(overrides: Record<string, unknown> = {}) {
  return {
    directory: { signedIn: true, state: 'online' },
    environmentId: 'env-this',
    installs: [],
    installsError: null,
    requests: [],
    delegation: { linear: false },
    ...overrides,
  };
}

const MEMBERS = {
  members: [
    { id: 'u-ann', name: 'Ann Lee', displayName: 'ann' },
    { id: 'u-bob', name: 'Bob Stone', displayName: 'bob' },
    { id: 'u-carla', name: 'Carla Diaz', displayName: 'carla' },
    { id: 'u-dev', name: 'Dev Patel', displayName: 'dev' },
    { id: 'u-eve', name: 'Eve Okafor', displayName: 'eve' },
    { id: 'u-iris', name: 'Iris Installer', displayName: 'iris' },
  ],
  truncated: false,
};

interface Fixture {
  readonly status: number;
  readonly body: unknown;
  /** Text the panel shows for this fixture. */
  readonly expected: readonly string[];
  /** The panel data-state this fixture settles in (PAN-7000). */
  readonly state: 'ready' | 'error';
}

const FIXTURES: Record<string, Fixture> = {
  empty: { status: 200, body: view(), expected: ['No Linear or Slack workspace has installed Overdeck yet, and no Google Chat is connected.', 'No recorded requests.'], state: 'ready' },
  signedOut: {
    status: 200,
    body: view({
      directory: { signedIn: false, state: 'off' },
      installs: null,
      installsError: { code: 'offline', message: 'Sign in with pan account login and wait for the overdeck.ai directory to connect' },
    }),
    expected: ['Sign in to overdeck.ai to connect Linear, Slack or Google Chat: run pan account login.'],
    state: 'ready',
  },
  offline: {
    status: 200,
    body: view({
      directory: { signedIn: true, state: 'connecting' },
      installs: null,
      installsError: { code: 'offline', message: 'Sign in with pan account login and wait for the overdeck.ai directory to connect' },
      requests: [request(0), request(1)],
    }),
    expected: ['Sign in with pan account login and wait for the overdeck.ai directory to connect', 'ENG-100', 'ENG-101'],
    state: 'ready',
  },
  denied: { status: 403, body: { error: 'admin scope required' }, expected: ['This device cannot manage integrations. Open Settings on the machine itself.'], state: 'error' },
  error: { status: 500, body: { error: 'Integration request failed', code: 'internal' }, expected: ['Could not load integrations: Integration request failed'], state: 'error' },
  populated: {
    status: 200,
    body: view({
      installs: [
        install(),
        install({
          workspaceId: 'ws-beta',
          workspaceName: 'Beta Labs',
          environmentId: 'env-laptop',
          status: 'reconnect',
          deletesAt: Date.UTC(2027, 0, 31, 12),
          allowlist: [],
          target: { thisMachine: false, label: 'laptop' },
        }),
      ],
      requests: [0, 1, 2, 3, 4].map((index) => request(index)),
      delegation: { linear: true },
    }),
    expected: ['Acme Product Engineering', 'Needs reconnect', 'Events go to laptop', 'Reconnect by Jan 31, 2027. After that, overdeck.ai deletes this installation and its allowlist.', '3 of 200 people besides the installer', 'Delegation is on on this machine.'],
    state: 'ready',
  },
};

/**
 * A cached snapshot keeps the route mounted when a health probe times out under load; without it
 * `BackendConnectionBoundary` swaps /settings for the first-load screen (PAN-7000). `issuesStripped`
 * must be explicit: an empty `issues` array otherwise reads as stripped.
 */
const SNAPSHOT_CACHE = {
  data: { sequence: 1, timestamp: new Date(NOW).toISOString(), specialists: [], backendPanes: [], derivedIssueStates: [], issues: [], agents: [] },
  timestamp: new Date(NOW).toISOString(),
  issuesStripped: false,
};

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

/** `hold`: the list GET is answered only once this promise resolves, so a test can see the loading state. */
async function serveIntegrations(page: Page, fixture: Fixture, hold?: Promise<void>, onAnswered?: () => void): Promise<void> {
  await page.route('**/api/anywhere/integrations**', async (route: Route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (method === 'GET' && url.pathname === '/api/anywhere/integrations') {
      if (hold) await hold;
      await route.fulfill({ status: fixture.status, json: fixture.body });
      onAnswered?.();
      return;
    }
    if (method === 'GET' && url.pathname.endsWith('/members')) return route.fulfill({ json: MEMBERS });
    return route.fulfill({ status: 404, json: { error: 'not in this fixture' } });
  });
}

async function openPanel(
  browser: Browser,
  viewport: Viewport,
  theme: Theme,
  fixture: Fixture,
  { hold, onAnswered, settle = true }: { hold?: Promise<void>; onAnswered?: () => void; settle?: boolean } = {},
): Promise<Page> {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], ...(viewport === 'phone' ? PHONE_DEVICE : {}) });
  await context.addInitScript(
    ({ value, closeFeed, cache }) => {
      try {
        window.localStorage.setItem('overdeck.ui.theme', value);
        window.localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
        // The app shell's session activity feed defaults open and would narrow a phone page.
        if (closeFeed) window.localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
      } catch {
        /* storage blocked */
      }
    },
    { value: theme, closeFeed: viewport === 'phone', cache: SNAPSHOT_CACHE },
  );
  const page = await context.newPage();
  await serveIntegrations(page, fixture, hold, onAnswered);
  // A fresh context has no WS credential on the isolated server; close it so the page never waits on it.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
  const panel = page.locator(PANEL);
  await panel.scrollIntoViewIfNeeded({ timeout: 60_000 });
  await expect(panel).toBeVisible();
  if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
  if (settle) await expect(panel).toHaveAttribute('data-state', fixture.state);
  return page;
}

for (const [state, fixture] of Object.entries(FIXTURES)) {
  test.describe(`${state} fixture`, () => {
    for (const viewport of ['phone', 'desktop'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        test(`${state} at ${VIEWPORTS[viewport].width} px in ${theme} theme`, async ({ browser }) => {
          const page = await openPanel(browser, viewport, theme, fixture);
          const panel = page.locator(PANEL);
          for (const text of fixture.expected) await expect(panel.getByText(text, { exact: false }).first()).toBeVisible();
          const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
          expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
          // Let fonts settle before the screenshot.
          await page.waitForTimeout(300);
          await panel.screenshot({ path: path.join(SHOT_DIR, `${state}-${VIEWPORTS[viewport].width}-${theme}.png`) });
          await page.context().close();
        });
      }
    }
  });
}

test('shows the loading text while the list is on its way', async ({ browser }) => {
  // The GET waits for release() instead of a fixed delay, which a slow page load under CPU load
  // could outlast (PAN-7000).
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let onAnswered!: () => void;
  const answered = new Promise<void>((resolve) => {
    onAnswered = resolve;
  });
  const page = await openPanel(browser, 'desktop', 'light', FIXTURES.populated!, { hold, onAnswered, settle: false });
  const panel = page.locator(PANEL);
  await expect(panel).toHaveAttribute('data-state', 'loading');
  await expect(panel.getByText('Loading integrations…')).toBeVisible();
  release();
  await answered;
  await expect(panel).toHaveAttribute('data-state', 'ready');
  await expect(panel.getByText('Acme Product Engineering')).toBeVisible();
  await page.context().close();
});

/** The accessible name of the focused element: aria-label, else its text. */
async function focusedName(page: Page): Promise<{ name: string; inPanel: boolean }> {
  return page.evaluate((panelSelector) => {
    const active = document.activeElement as HTMLElement | null;
    const panel = document.querySelector(panelSelector);
    return {
      name: (active?.getAttribute('aria-label') ?? active?.textContent ?? '').trim(),
      inPanel: Boolean(active && panel?.contains(active)),
    };
  }, PANEL);
}

test('every control works from the keyboard', async ({ browser }) => {
  const page = await openPanel(browser, 'desktop', 'light', FIXTURES.populated!);
  const panel = page.locator(PANEL);
  await expect(panel.getByText('Acme Product Engineering')).toBeVisible();

  // Tab from Refresh through the panel and record every control it reaches.
  await panel.getByRole('button', { name: 'Refresh' }).focus();
  const reached = new Set<string>([(await focusedName(page)).name]);
  for (let press = 0; press < 40; press += 1) {
    await page.keyboard.press('Tab');
    const focused = await focusedName(page);
    if (!focused.inPanel) break;
    reached.add(focused.name);
  }
  for (const name of ['Refresh', 'Install Linear', 'Remove Ann Lee', 'Remove Bob Stone', 'Remove Chen Wei-Lin Hargreaves-Montgomery', 'Add people', 'Reconnect', 'Uninstall']) {
    expect(reached, `Tab reaches ${name}`).toContain(name);
  }

  // Enter opens the uninstall confirmation; Escape closes it.
  const acme = panel.locator('[data-install-id="ws-acme"]');
  await acme.getByRole('button', { name: 'Uninstall' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Uninstall Overdeck from Acme Product Engineering?')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // Enter opens the member picker with the filter focused; typing filters; Escape returns focus.
  const addPeople = acme.getByRole('button', { name: 'Add people' });
  await addPeople.focus();
  await page.keyboard.press('Enter');
  const filter = acme.getByLabel('Filter members');
  await expect(filter).toBeFocused();
  await expect(acme.getByRole('button', { name: 'Allow Carla Diaz' })).toBeVisible();
  await page.keyboard.type('dev');
  await expect(acme.getByRole('button', { name: 'Allow Dev Patel' })).toBeVisible();
  await expect(acme.getByRole('button', { name: 'Allow Carla Diaz' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(filter).toHaveCount(0);
  await expect(addPeople).toBeFocused();
  await page.context().close();
});
