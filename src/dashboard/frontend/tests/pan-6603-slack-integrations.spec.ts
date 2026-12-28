/**
 * The Slack side of Settings → Anywhere → Integrations at phone and desktop widths, light and dark
 * (PAN-6603 WI-5, FR-1, FR-3, FR-4, NFR-1).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live
 * dashboard on :3011). `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * `/api/anywhere/integrations**` is intercepted, and the answers keep their state in the test: a
 * reload reads what the page saved. The install link is intercepted too, so the new tab never leaves
 * this machine. Every test has its own browser context. Screenshots go to `test-results/pan-6603/`
 * and are not committed.
 */

import path from 'node:path';
import { test, expect, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const SHOT_DIR = path.join('test-results', 'pan-6603');
const PANEL = '[data-component="anywhere-integrations-panel"]';
const INSTALL_URL = 'https://overdeck.ai/i/slack/install?state=test-state';
const SLACK_PATH = '/api/anywhere/integrations/slack/T0123ABCD';

type Theme = 'light' | 'dark';
const VIEWPORTS = {
  phone: { width: 390, height: 3200 },
  desktop: { width: 1440, height: 2200 },
} as const;
type Viewport = keyof typeof VIEWPORTS;

const NOW = Date.now();

interface Person {
  readonly id: string;
  readonly name: string;
}

function install(provider: 'linear' | 'slack', workspaceId: string, workspaceName: string, allowlist: readonly Person[]) {
  return {
    provider,
    workspaceId,
    workspaceName,
    environmentId: 'env-this',
    status: 'active',
    installedAt: NOW - 3 * 24 * 60 * 60_000,
    installer: { id: 'U0IRIS', name: 'Iris Installer' },
    allowlist,
    target: { thisMachine: true, label: 'desk' },
  };
}

const LINEAR = install('linear', 'ws-acme', 'Acme Product Engineering', [{ id: 'u-ann', name: 'Ann Lee' }]);

const MEMBERS = {
  members: [
    { id: 'U0DEV', name: 'Dev Patel', displayName: 'dev' },
    { id: 'U0EVE', name: 'Eve Okafor', displayName: 'Eve Okafor' },
    { id: 'U0IRIS', name: 'Iris Installer', displayName: 'Iris' },
  ],
  truncated: false,
};

const CHANNELS = [
  { id: 'C0APP', name: 'app', isPrivate: false },
  { id: 'C0LONG', name: 'a-channel-with-a-very-long-name-that-has-to-wrap-on-a-small-phone-screen-without-a-scroll', isPrivate: true },
  { id: 'C0WEB', name: 'web', isPrivate: false },
];

const PROJECTS = [
  { key: 'krux', name: 'Krux' },
  { key: 'mind-your-now', name: 'Mind Your Now, the project with the long name' },
];

/** overdeck.ai and this machine's config, as far as the page can see them. */
class Backend {
  slackInstalled = false;
  delegation = false;
  people: Person[] = [];
  channelProjects: Record<string, string> = { D0GONE: 'old-project' };
  readonly unexpected: string[] = [];

  installs() {
    return this.slackInstalled ? [LINEAR, install('slack', 'T0123ABCD', 'Acme Chat', this.people)] : [LINEAR];
  }

  async answer(route: Route): Promise<void> {
    const request = route.request();
    const call = `${request.method()} ${new URL(request.url()).pathname}`;
    const body = () => request.postDataJSON() as Record<string, unknown>;
    switch (call) {
      case 'GET /api/anywhere/integrations':
        return route.fulfill({
          json: {
            directory: { signedIn: true, state: 'online' },
            environmentId: 'env-this',
            installs: this.installs(),
            installsError: null,
            requests: [],
            delegation: { linear: true, slack: this.delegation },
            jiraSignIn: 'unavailable',
            jiraBindings: null,
          },
        });
      case 'POST /api/anywhere/integrations/install':
        expect(body()).toEqual({ provider: 'slack' });
        this.delegation = true;
        return route.fulfill({ json: { url: INSTALL_URL, expiresAt: Date.now() + 900_000 } });
      case `GET ${SLACK_PATH}/members`:
        return route.fulfill({ json: MEMBERS });
      case `POST ${SLACK_PATH}/allowlist`:
        this.people = [...this.people, ...(body()['add'] as Person[])];
        return route.fulfill({ json: { installs: this.installs() } });
      case `GET ${SLACK_PATH}/channels`:
        return route.fulfill({ json: { channels: CHANNELS, truncated: false, channelProjects: this.channelProjects, projects: PROJECTS } });
      case `POST ${SLACK_PATH}/channels`: {
        const { channelId, projectKey } = body() as { channelId: string; projectKey: string | null };
        const { [channelId]: _old, ...rest } = this.channelProjects;
        this.channelProjects = projectKey === null ? rest : { ...rest, [channelId]: projectKey };
        return route.fulfill({ json: { channelProjects: this.channelProjects } });
      }
      default:
        this.unexpected.push(call);
        return route.fulfill({ status: 404, json: { error: 'not in this fixture' } });
    }
  }
}

/** Keeps the route mounted when a health probe times out under load (PAN-7000, see the PAN-6528 spec). */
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

async function newContext(browser: Browser, viewport: Viewport, theme: Theme, backend: Backend): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: VIEWPORTS[viewport], ...(viewport === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(
    ({ value, closeFeed, cache }) => {
      try {
        window.localStorage.setItem('overdeck.ui.theme', value);
        window.localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache));
        if (closeFeed) window.localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
      } catch {
        /* storage blocked */
      }
    },
    { value: theme, closeFeed: viewport === 'phone', cache: SNAPSHOT_CACHE },
  );
  // On the context, so the new tab of an install is caught as well.
  await context.route('https://overdeck.ai/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Install</title><p>Slack install page</p>' }));
  await context.route('**/api/anywhere/integrations**', (route) => backend.answer(route));
  return context;
}

async function panelReady(page: Page) {
  const panel = page.locator(PANEL);
  await panel.scrollIntoViewIfNeeded({ timeout: 60_000 });
  await expect(panel).toHaveAttribute('data-state', 'ready');
  return panel;
}

async function openPanel(context: BrowserContext, theme: Theme) {
  const page = await context.newPage();
  // A fresh context has no WS credential on the isolated server; close it so the page never waits on it.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
  const panel = await panelReady(page);
  if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
  return { page, panel };
}

for (const viewport of ['phone', 'desktop'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    const width = VIEWPORTS[viewport].width;
    test(`installs Slack, allows a person and sets a channel default at ${width} px in ${theme} theme`, async ({ browser }) => {
      const backend = new Backend();
      const context = await newContext(browser, viewport, theme, backend);
      const { page, panel } = await openPanel(context, theme);

      // Install: the new tab opens overdeck.ai's link, and Slack requests are on when the page reads again.
      const [tab] = await Promise.all([context.waitForEvent('page'), panel.getByRole('button', { name: 'Install Slack' }).click()]);
      await tab.waitForURL(INSTALL_URL);
      await expect(tab.getByText('Slack install page')).toBeVisible();
      await tab.close();
      backend.slackInstalled = true;
      await panel.getByRole('button', { name: 'Refresh' }).click();

      const row = panel.locator('[data-install-id="T0123ABCD"]');
      await expect(row).toContainText('Slack · Events go to this machine');
      await expect(panel.locator('[data-install-id="ws-acme"]')).toContainText('Linear · Events go to this machine');
      await expect(panel.getByTestId('integrations-slack-delegation')).toHaveText('Slack requests run on this machine.');

      // A person.
      await row.getByRole('button', { name: 'Add people' }).click();
      await row.getByRole('button', { name: 'Allow Dev Patel' }).click();
      await expect(row.getByRole('button', { name: 'Remove Dev Patel' })).toBeVisible();
      await row.getByRole('button', { name: 'Add people' }).click();

      // A channel's default project.
      await row.getByRole('button', { name: 'Channel defaults' }).click();
      const select = row.getByRole('combobox', { name: 'Default project for #web' });
      await expect(select).toHaveValue('');
      await select.selectOption('mind-your-now');
      await expect(select).toBeEnabled();
      await expect(select).toHaveValue('mind-your-now');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await panelReady(page);
      await expect(row.getByText('Acme Chat')).toBeVisible();
      await expect(row.getByRole('button', { name: 'Remove Dev Patel' })).toBeVisible();
      await row.getByRole('button', { name: 'Channel defaults' }).click();
      await expect(select).toHaveValue('mind-your-now');
      await expect(row.getByText('D0GONE')).toBeVisible();

      const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
      // Let fonts settle before the screenshot.
      await page.waitForTimeout(300);
      await panel.screenshot({ path: path.join(SHOT_DIR, `slack-${width}-${theme}.png`) });
      expect(backend.unexpected).toEqual([]);
      await context.close();
    });
  }
}

test('an account with only Linear sees no provider name, Slack line or channel defaults', async ({ browser }) => {
  const backend = new Backend();
  const context = await newContext(browser, 'desktop', 'light', backend);
  const { panel } = await openPanel(context, 'light');
  const row = panel.locator('[data-install-id="ws-acme"]');
  await expect(row).toContainText('Events go to this machine');
  await expect(row).not.toContainText('Linear ·');
  await expect(panel.getByTestId('integrations-delegation')).toHaveText('Delegation is on on this machine.');
  await expect(panel.getByTestId('integrations-slack-delegation')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Channel defaults' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Install Slack' })).toBeVisible();
  await context.close();
});
