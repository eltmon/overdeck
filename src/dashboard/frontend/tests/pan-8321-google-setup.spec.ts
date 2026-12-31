/**
 * Every state of the Google row in Home's set-up card (PAN-8321), at 1440 and 390 px.
 *
 * It runs against an isolated dashboard in a browser context of its own. All setup routes are stubbed, so
 * nothing is installed and no sign-in opens. `npm run build` first: the fixture serves the built frontend.
 * The pictures go to Playwright's output folder; docs/design/pan-8321/pictures holds one copy.
 */
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { SetupInstallJob, SetupInstallTargets } from '../src/components/home/useSetupInstalls';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);

const AGENTS = [
  ['claude', 'claude-code', 'Claude'], ['codex', 'codex', 'Codex'], ['pi', 'pi', 'Pi'],
  ['opencode', 'opencode', 'OpenCode'], ['agy', 'antigravity', 'Antigravity'],
] as const;
const TARGETS = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode', 'agy'] as const;
const STARTED = '2026-12-31T10:00:00.000Z';
const RUNNING: SetupInstallJob = {
  state: 'running', trigger: 'button', startedAt: STARTED, detail: 'Downloading from Google, 134 MB', missing: null,
};

type Google = 'missing' | 'installed' | 'signed-in';

/** What the server answers with a default model of Claude and no other program than agy. */
function prerequisites(google: Google) {
  const found = (id: string) => id === 'agy' && google !== 'missing';
  const signIn = google === 'signed-in' ? 'ok' : google === 'installed' ? 'missing' : 'unchecked';
  return {
    platform: 'linux',
    allRequiredFound: true,
    checks: [
      { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40' },
      { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3' },
      { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: true, version: '27' },
      ...AGENTS.map(([id, , name]) => ({ id, name, required: false, purpose: 'p', found: found(id), version: null })),
    ],
    auth: { claude: { ok: false, detail: 'Not signed in' }, gh: { installed: true, ok: true } },
    backend: { name: 'herdr', available: true, reason: null },
    memory: { availableGb: 31.2, warnGb: 4, low: false },
    codingAgents: {
      state: { missing: 'none-installed', installed: 'needs-sign-in', 'signed-in': 'ready' }[google],
      defaultModel: 'claude-sonnet-5-5',
      defaultHarness: 'claude-code',
      signInHarness: google === 'installed' ? 'antigravity' : null,
      agents: AGENTS.map(([id, harness, name]) => ({
        harness, label: name, shortLabel: name, prerequisiteId: id, installed: found(id),
        signIn: id === 'agy' ? signIn : 'unchecked',
        signInDetail: id === 'agy' && google === 'signed-in' ? 'Signed in with Google' : null,
        signInCommands: id === 'agy' && google === 'installed' ? ['agy login'] : [],
        signInHint: null,
        ready: id === 'agy' && google === 'signed-in',
      })),
    },
  };
}

/** A page whose setup routes answer from `server`, which the test changes. */
async function openHome(page: Page, baseUrl: string, server: { google: Google; targets: SetupInstallTargets; posts: string[] }) {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'simple');
    window.open = () => null; // The window of the sign-in.
  });
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: prerequisites(server.google) }));
  await page.route(/\/api\/prereqs\//, (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === 'GET') return route.fulfill({ json: { starting: false, targets: server.targets } });
    server.posts.push(pathname);
    if (pathname.endsWith('/terminals/agy')) return route.fulfill({ json: { sessionName: 'reauth-stub' } });
    if (!pathname.endsWith('/installs/agy')) return route.abort();
    server.targets.agy = { block: null, job: RUNNING };
    return route.fulfill({ status: 202, json: server.targets.agy });
  });
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.goto(`${baseUrl}/`);
  const card = page.locator('[data-component="get-set-up-card"]');
  await expect(card).toBeVisible({ timeout: 20_000 });
  return card;
}

const targets = (): SetupInstallTargets =>
  Object.fromEntries(TARGETS.map((id) => [id, { block: null, job: { state: 'idle' } }])) as unknown as SetupInstallTargets;

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

for (const width of [1440, 390]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 900 } });
    const picture = (page: Page, info: TestInfo, state: string) =>
      page.locator('[data-component="get-set-up-card"]').screenshot({ path: info.outputPath(`${width}-${state}.png`), animations: 'disabled' });

    test('from the offer to the sign-in', async ({ page }, info) => {
      const server = { google: 'missing' as Google, targets: targets(), posts: [] as string[] };
      const card = await openHome(page, dashboard.baseUrl, server);
      const row = card.locator('[data-setup-row="install-agy"]');
      await expect(row).toContainText('Continue with Google');
      await expect(row).toContainText('May also work without paying. 18 or older, not in every country');
      await picture(page, info, 'offered');

      await row.getByRole('button', { name: 'Set up' }).click();
      await expect(row).toContainText('Downloading from Google, 134 MB');
      await expect(row.getByRole('button')).toHaveCount(0);
      await picture(page, info, 'downloading');

      server.targets.agy.job = { state: 'waiting', trigger: 'button', startedAt: STARTED, reason: 'offline', retryAt: STARTED, missing: null };
      await expect(row).toContainText('No network. Overdeck tries again by itself.');
      await picture(page, info, 'no-network');

      server.targets.agy.job = {
        state: 'failed', trigger: 'button', startedAt: STARTED, finishedAt: STARTED,
        message: 'the download has fewer bytes than the pinned 134345772; nothing was installed',
      };
      await expect(row).toContainText('The install did not finish');
      await picture(page, info, 'failed');

      await row.getByRole('button', { name: 'Try again' }).click();
      await expect(row.getByLabel('installing')).toBeVisible();
      server.google = 'installed';
      server.targets.agy.job = { state: 'succeeded', trigger: 'button', startedAt: STARTED, finishedAt: STARTED };
      const signIn = card.locator('[data-setup-row="sign-in"]');
      await expect(signIn).toContainText('Continue with Google');
      await expect(signIn).toContainText('18 or older, not in every country');
      await picture(page, info, 'sign-in');

      await signIn.getByRole('button', { name: 'Sign in' }).click();
      await expect.poll(() => server.posts).toEqual(['/api/prereqs/installs/agy', '/api/prereqs/installs/agy', '/api/prereqs/terminals/agy']);
      server.google = 'signed-in';
      await expect(signIn).toContainText('Signed in with Google', { timeout: 15_000 });
      await expect(signIn.getByRole('button')).toHaveCount(0);
      await picture(page, info, 'signed-in');
    });

    test('a system without a build has no button', async ({ page }, info) => {
      const server = { google: 'missing' as Google, targets: targets(), posts: [] as string[] };
      server.targets.agy.block = 'unsupported-platform';
      const card = await openHome(page, dashboard.baseUrl, server);
      const row = card.locator('[data-setup-row="install-agy"]');
      await expect(row).toContainText('Overdeck cannot install this on this operating system.');
      await expect(row.getByRole('button')).toHaveCount(0);
      await picture(page, info, 'not-offered');
    });
  });
}
