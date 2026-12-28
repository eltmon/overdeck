/**
 * The Google Chat side of Settings → Anywhere → Integrations at phone and desktop widths, light and
 * dark (PAN-7720 WI-6).
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never the operator's live
 * dashboard on :3011). `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * `/api/anywhere/integrations**` is intercepted, and the answers keep their state in the test: a
 * reload reads what the page saved. The connect link is intercepted too, so the new tab never leaves
 * this machine. Every test has its own browser context. Screenshots go to `test-results/pan-7720/`
 * and are not committed.
 */

import path from 'node:path';
import { test, expect, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const SHOT_DIR = path.join('test-results', 'pan-7720');
const PANEL = '[data-component="anywhere-integrations-panel"]';
const INSTALL_URL = 'https://overdeck.ai/i/google-chat/install?state=test-state';
const CHAT_PATH = '/api/anywhere/integrations/google-chat/1001';
const NOT_OFFERED = 'overdeck.ai does not offer the Google Chat app yet';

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

const ADA: Person = { id: '1001', name: 'Ada Lovelace' };
const BO: Person = { id: '1002', name: 'Bo Diddley' };

function install(provider: 'linear' | 'google-chat', workspaceId: string, workspaceName: string, installer: Person, allowlist: readonly Person[]) {
  return {
    provider,
    workspaceId,
    workspaceName,
    environmentId: 'env-this',
    status: 'active',
    installedAt: NOW - 3 * 24 * 60 * 60_000,
    installer,
    allowlist,
    target: { thisMachine: true, label: 'desk' },
  };
}

const LINEAR = install('linear', 'ws-acme', 'Acme Product Engineering', { id: 'u-iris', name: 'Iris Installer' }, [{ id: 'u-ann', name: 'Ann Lee' }]);

const MEMBERS = { members: [ADA, BO].map((person) => ({ ...person, displayName: person.name })), truncated: false };

const SPACES = [
  { id: 'BBBB', name: 'A space with a very long name that has to wrap on a small phone screen without a sideways scroll' },
  { id: 'AAAA', name: 'Team' },
  { id: 'CCCC', name: null },
];

const PROJECTS = [
  { key: 'krux', name: 'Krux' },
  { key: 'mind-your-now', name: 'Mind Your Now, the project with the long name' },
];

/** overdeck.ai and this machine's config, as far as the page can see them. */
class Backend {
  offered = true;
  connected = false;
  delegation = false;
  people: Person[] = [];
  spaceProjects: Record<string, string> = { DDDD: 'old-project' };
  readonly unexpected: string[] = [];

  installs() {
    return this.connected ? [LINEAR, install('google-chat', ADA.id, ADA.name, ADA, this.people)] : [LINEAR];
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
            delegation: { linear: true, slack: false, googleChat: this.delegation },
            jiraSignIn: 'unavailable',
            jiraBindings: null,
          },
        });
      case 'POST /api/anywhere/integrations/install':
        expect(body()).toEqual({ provider: 'google-chat' });
        if (!this.offered) return route.fulfill({ status: 503, json: { error: NOT_OFFERED, code: 'integration_not_configured' } });
        this.delegation = true;
        return route.fulfill({ json: { url: INSTALL_URL, expiresAt: Date.now() + 900_000 } });
      case `GET ${CHAT_PATH}/members`:
        return route.fulfill({ json: MEMBERS });
      case `POST ${CHAT_PATH}/allowlist`:
        this.people = [...this.people, ...(body()['add'] as Person[])];
        return route.fulfill({ json: { installs: this.installs() } });
      case `GET ${CHAT_PATH}/spaces`:
        return route.fulfill({ json: { spaces: SPACES, truncated: false, spaceProjects: this.spaceProjects, projects: PROJECTS } });
      case `POST ${CHAT_PATH}/spaces`: {
        const { spaceId, projectKey } = body() as { spaceId: string; projectKey: string | null };
        const { [spaceId]: _old, ...rest } = this.spaceProjects;
        this.spaceProjects = projectKey === null ? rest : { ...rest, [spaceId]: projectKey };
        return route.fulfill({ json: { spaceProjects: this.spaceProjects } });
      }
      case `DELETE ${CHAT_PATH}`:
        this.connected = false;
        return route.fulfill({ json: { installs: this.installs() } });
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
  // On the context, so the new tab of a connect is caught as well.
  await context.route('https://overdeck.ai/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Connect</title><p>Google sign-in page</p>' }));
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
    test(`connects Google Chat, allows a person, sets a space default and disconnects at ${width} px in ${theme} theme`, async ({ browser }) => {
      const backend = new Backend();
      const context = await newContext(browser, viewport, theme, backend);
      const { page, panel } = await openPanel(context, theme);
      const row = panel.locator('[data-install-id="1001"]');

      // Connect: the new tab opens overdeck.ai's link, and Google Chat requests are on when the page reads again.
      const [tab] = await Promise.all([context.waitForEvent('page'), panel.getByRole('button', { name: 'Connect Google Chat' }).click()]);
      await tab.waitForURL(INSTALL_URL);
      await expect(tab.getByText('Google sign-in page')).toBeVisible();
      await tab.close();
      backend.connected = true;
      await panel.getByRole('button', { name: 'Refresh' }).click();

      await expect(row).toContainText('Google Chat · Events go to this machine · Connected 3d ago · Ada Lovelace (always allowed)');
      await expect(panel.locator('[data-install-id="ws-acme"]')).toContainText('Linear · Events go to this machine');
      await expect(panel.getByTestId('integrations-google-chat-delegation')).toHaveText('Google Chat requests run on this machine.');

      // A person.
      await row.getByRole('button', { name: 'Add people' }).click();
      await row.getByRole('button', { name: 'Allow Bo Diddley' }).click();
      await expect(row.getByRole('button', { name: 'Remove Bo Diddley' })).toBeVisible();
      await row.getByRole('button', { name: 'Add people' }).click();

      // A space's default project.
      await row.getByRole('button', { name: 'Space defaults' }).click();
      const select = row.getByRole('combobox', { name: 'Default project for Team' });
      await expect(select).toHaveValue('');
      await select.selectOption('mind-your-now');
      await expect(select).toBeEnabled();
      await expect(select).toHaveValue('mind-your-now');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await panelReady(page);
      await expect(row.getByText('Ada Lovelace', { exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Remove Bo Diddley' })).toBeVisible();
      await row.getByRole('button', { name: 'Space defaults' }).click();
      await expect(select).toHaveValue('mind-your-now');
      await expect(row.getByText('Space without a name (CCCC)')).toBeVisible();
      await expect(row.getByText('DDDD')).toBeVisible();

      const widths = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
      expect(widths.scrollWidth).toBeLessThanOrEqual(widths.innerWidth);
      // Let fonts settle before the screenshot.
      await page.waitForTimeout(300);
      await panel.screenshot({ path: path.join(SHOT_DIR, `google-chat-${width}-${theme}.png`) });

      await row.getByRole('button', { name: 'Disconnect' }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('Disconnect Google Chat for Ada Lovelace?');
      await dialog.getByRole('button', { name: 'Disconnect' }).click();
      await expect(row).toHaveCount(0);
      await expect(panel.locator('[data-install-id="ws-acme"]')).toBeVisible();
      expect(backend.unexpected).toEqual([]);
      await context.close();
    });
  }
}

test('says that overdeck.ai does not offer Google Chat yet, closes the new tab and adds no row', async ({ browser }) => {
  const backend = new Backend();
  backend.offered = false;
  const context = await newContext(browser, 'desktop', 'light', backend);
  const { page, panel } = await openPanel(context, 'light');
  const [tab] = await Promise.all([context.waitForEvent('page'), panel.getByRole('button', { name: 'Connect Google Chat' }).click()]);
  await expect(page.getByText(NOT_OFFERED)).toBeVisible();
  await expect.poll(() => tab.isClosed()).toBe(true);
  await expect(panel.locator('[data-install-id="ws-acme"]')).toBeVisible();
  await expect(panel.locator('[data-install-id]')).toHaveCount(1);
  await expect(panel.getByTestId('integrations-google-chat-delegation')).toHaveCount(0);
  await context.close();
});
