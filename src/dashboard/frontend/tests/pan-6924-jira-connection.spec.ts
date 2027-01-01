/**
 * Settings → Tracker Keys → Connect Jira at phone and desktop widths, light and dark (PAN-6924 WI-6, PAN-8217).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live
 * dashboard on :3011). `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * The integrations, account and tracker-status routes are intercepted with inline fixtures, and every
 * request to another host is blocked and fails the test, so nothing reaches overdeck.ai or Atlassian.
 * Screenshots go to `test-results/pan-6924/` and are not committed.
 */
import path from 'node:path';
import { test, expect, type Browser, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

test.setTimeout(120_000);

const SHOT_DIR = path.join('test-results', 'pan-6924');
const SECTION = '#tracker-keys';
const VIEWPORTS = { phone: { width: 390, height: 3200 }, desktop: { width: 1440, height: 2200 } } as const;
type Viewport = keyof typeof VIEWPORTS;
type Theme = 'light' | 'dark';

const A = 'https://acme-product-engineering.atlassian.net';
const B = 'https://beta.atlassian.net';

const grant = (id: string, site: string, name: string, status = 'active') => ({
  provider: 'jira', workspaceId: id.repeat(64), workspaceName: site, environmentId: 'env', status, installedAt: 1,
  installer: { id: 'hash', name: 'Jira user' }, allowlist: [], jira: { site, cloudId: 'cloud' }, target: { thisMachine: true, label: 'desk' },
  // PAN-6978: a reconnect grant's live name is untested here.
  ...(status === 'reconnect' ? {} : { jiraPerson: name }),
});
const bound = (id: string, site: string) => ({ site, state: 'selected', workspaceId: id.repeat(64) });
const view = (over: Record<string, unknown> = {}) => ({
  directory: { signedIn: true, state: 'online' }, environmentId: 'env', installs: [], installsError: null, requests: [],
  delegation: { linear: false }, jiraSignIn: 'available', jiraBindings: { defaultSite: null, sites: [] }, ...over,
});
const ACCOUNT = {
  signedIn: false, githubLogin: null, manageUrl: null, plan: null, relayIncluded: null, lapsedAt: null, tokenRejected: false, relay: null, canSignIn: true, accountError: null,
  signIn: { state: 'idle', authorizeUrl: null, message: null },
};
const DISCLOSURE = 'Use an API token';
const form = (section: Locator) => section.getByRole('button', { name: 'Check and save' });

interface State {
  readonly body: unknown;
  readonly jiraSites?: ReadonlyArray<{ site: string; state: string; message: string; repair: string | null }>;
  check(section: Locator, page: Page): Promise<void>;
}

const STATES: Record<string, State> = {
  'signed-out': {
    body: view({ directory: { signedIn: false, state: 'off' }, installs: null, installsError: { code: 'offline', message: 'offline' }, jiraSignIn: 'unknown' }),
    async check(section) {
      await expect(section.getByText('Use an API token, or sign in to overdeck.ai to use your Atlassian sign-in.')).toBeVisible();
      await expect(section.getByRole('button', { name: 'Sign in' })).toBeVisible();
      await expect(form(section)).toBeVisible();
    },
  },
  available: {
    body: view(),
    async check(section) {
      await expect(section.getByRole('button', { name: 'Connect Jira' })).toBeVisible();
      await expect(form(section)).toBeHidden();
      await section.getByText(DISCLOSURE, { exact: true }).click();
      await expect(form(section)).toBeVisible();
    },
  },
  connected: {
    body: view({ installs: [grant('a', A, 'Ada Lovelace')], jiraBindings: { defaultSite: A, sites: [bound('a', A)] } }),
    async check(section) {
      await expect(section.getByText('Signed in as Ada Lovelace')).toBeVisible();
      await expect(section.getByRole('button', { name: 'Disconnect' })).toBeVisible();
      await expect(section.getByRole('button', { name: 'Connect another site' })).toBeVisible();
    },
  },
  'two-sites': {
    body: view({
      installs: [grant('a', A, 'Ada Lovelace', 'reconnect'), grant('b', B, 'Ada Lovelace')],
      jiraBindings: { defaultSite: A, sites: [bound('a', A), bound('b', B)] },
    }),
    jiraSites: [
      { site: A, state: 'needs_reconnect', message: 'x', repair: 'sign_in' },
      { site: B, state: 'connected', message: 'Connected', repair: null },
    ],
    async check(section, page) {
      await expect(section.getByText('Needs reconnect')).toBeVisible();
      await expect(section.getByRole('button', { name: 'Use an API token instead' })).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Reconnect Jira' })).toBeVisible();
      await expect(page.locator(`p[data-jira-site="${B}"]`)).toHaveCount(0);
    },
  },
  denied: {
    body: view(),
    async check(section, page) {
      const opened = page.waitForEvent('popup');
      await section.getByRole('button', { name: 'Connect Jira' }).click();
      await (await opened).close();
      await section.getByRole('button', { name: 'Check connection' }).click();
      await expect(section.getByText('No new sign-in yet.')).toBeVisible();
      await expect(section.getByRole('button', { name: 'Connect Jira' })).toBeEnabled();
    },
  },
  unavailable: {
    body: view({ jiraSignIn: 'unavailable' }),
    async check(section) {
      await expect(section.getByText('overdeck.ai does not offer the Jira sign-in at the moment. Use an API token.')).toBeVisible();
      for (const name of ['Jira site', 'E-mail', 'API token']) await expect(section.getByLabel(name, { exact: true })).toBeVisible();
      await expect(section.getByRole('button', { name: 'Connect Jira' })).toHaveCount(0);
      await expect(section.getByText(DISCLOSURE, { exact: true })).toBeHidden();
    },
  },
};

let dashboard: IsolatedDashboard;
test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});
test.afterAll(async () => {
  await dashboard?.stop();
});

async function open(browser: Browser, viewport: Viewport, theme: Theme, state: State): Promise<{ page: Page; foreign: string[] }> {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], ...(viewport === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(({ value, closeFeed }) => {
    try {
      window.localStorage.setItem('overdeck.ui.theme', value);
      // The app shell's session activity feed defaults open and would narrow a phone page.
      if (closeFeed) window.localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    } catch {
      /* storage blocked */
    }
  }, { value: theme, closeFeed: viewport === 'phone' });
  const { host } = new URL(dashboard.baseUrl);
  const foreign: string[] = [];
  await context.route((url) => /^https?:$/.test(url.protocol) && url.host !== host, async (route) => {
    foreign.push(route.request().url());
    await route.abort();
  });
  const page = await context.newPage();
  await page.route('**/api/anywhere/integrations**', (route) => route.request().method() === 'GET'
    ? route.fulfill({ json: state.body })
    // The tab opens a blank page here instead of overdeck.ai.
    : route.fulfill({ json: { url: 'about:blank#jira', expiresAt: Date.now() + 900_000 } }));
  await page.route('**/api/account', (route) => route.fulfill({ json: ACCOUNT }));
  await pollStatusRoutes(page);
  await page.route('**/api/tracker-status', (route) => route.fulfill({
    json: { primary: 'linear', configured: state.jiraSites ? [{ type: 'jira', name: 'Jira', hasKey: false, envVar: 'JIRA_API_TOKEN', isPrimary: false, jiraSites: state.jiraSites }] : [] },
  }));
  await seedEmptySnapshot(page);
  // A fresh context has no WS credential on the isolated server; close it so the page never waits on it.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/settings#tracker-keys`, { waitUntil: 'domcontentloaded' });
  await page.locator(SECTION).scrollIntoViewIfNeeded({ timeout: 60_000 });
  return { page, foreign };
}

for (const [name, state] of Object.entries(STATES)) {
  for (const viewport of ['phone', 'desktop'] as const) {
    for (const theme of ['light', 'dark'] as const) {
      test(`${name} at ${VIEWPORTS[viewport].width} px in ${theme} theme`, async ({ browser }) => {
        const { page, foreign } = await open(browser, viewport, theme, state);
        const section = page.locator(SECTION);
        await state.check(section, page);
        const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
        expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
        const shot = `${name}-${VIEWPORTS[viewport].width}-${theme}`;
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        // Sections above load on their own; shoot once this one has stopped moving.
        let last = '';
        await expect.poll(async () => {
          const box = JSON.stringify(await section.boundingBox());
          const still = box === last;
          last = box;
          return still;
        }, { intervals: [250] }).toBe(true);
        await section.screenshot({ path: path.join(SHOT_DIR, `${shot}.png`) });
        if (state.jiraSites) await page.screenshot({ path: path.join(SHOT_DIR, `${shot}-banner.png`), clip: { x: 0, y: 0, width: VIEWPORTS[viewport].width, height: 260 } });
        expect(foreign).toEqual([]);
        await page.context().close();
      });
    }
  }
}
