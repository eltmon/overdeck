/**
 * Every state of the ChatGPT row of Home's set-up card on Windows (PAN-8322), at 1440 and 390 px.
 *
 * It runs against an isolated dashboard in a browser context of its own. All setup routes are stubbed, so
 * nothing is installed and no sign-in opens. `npm run build` first: the fixture serves the built frontend.
 * The pictures go to Playwright's output folder; docs/design/pan-8322/pictures holds one copy.
 */
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { SetupInstallJob, SetupInstallTargets } from '../src/components/home/useSetupInstalls';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);

const AGENTS = [
  ['claude', 'claude-code', 'Claude'], ['codex', 'codex', 'Codex'], ['pi', 'pi', 'Pi'],
  ['opencode', 'opencode', 'OpenCode'], ['agy', 'antigravity', 'Google Antigravity'],
] as const;
const TARGETS = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode', 'agy'] as const;
/** What Overdeck cannot install on Windows. */
const BLOCKED: readonly string[] = ['tmux', 'socat', 'pi', 'opencode'];
const STARTED = '2027-01-01T10:00:00.000Z';
const RUNNING: SetupInstallJob = { state: 'running', trigger: 'button', startedAt: STARTED, detail: null, missing: null };

type ChatGpt = 'missing' | 'installed' | 'signed-in';

/** What the server answers on Windows with a default model of Claude and no other program than Codex. */
function prerequisites(chatGpt: ChatGpt) {
  const found = (id: string) => id === 'codex' && chatGpt !== 'missing';
  const signIn = { missing: 'unchecked', installed: 'missing', 'signed-in': 'ok' }[chatGpt];
  const detail = { missing: null, installed: 'Not signed in', 'signed-in': 'Signed in with ChatGPT' }[chatGpt];
  return {
    platform: 'win32',
    allRequiredFound: true,
    checks: [
      { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.56' },
      { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: true, version: '27' },
      ...AGENTS.map(([id, , name]) => ({ id, name, required: false, purpose: 'p', found: found(id), version: null })),
    ],
    auth: { claude: { ok: false, detail: 'Not signed in' }, gh: { installed: true, ok: true } },
    backend: { name: 'herdr', available: true, reason: null },
    memory: { availableGb: 31.2, warnGb: 4, low: false },
    codingAgents: {
      state: { missing: 'none-installed', installed: 'needs-sign-in', 'signed-in': 'ready' }[chatGpt],
      defaultModel: 'claude-sonnet-5-5',
      defaultHarness: 'claude-code',
      signInHarness: chatGpt === 'installed' ? 'codex' : null,
      agents: AGENTS.map(([id, harness, name]) => ({
        harness, label: name, shortLabel: name, prerequisiteId: id, installed: found(id),
        signIn: id === 'codex' ? signIn : 'unchecked',
        signInDetail: id === 'codex' ? detail : null,
        signInCommands: id === 'codex' && chatGpt === 'installed' ? ['codex login'] : [],
        signInHint: null,
        ready: id === 'codex' && chatGpt === 'signed-in',
      })),
    },
  };
}

/** A page whose setup routes answer from `server`, which the test changes. */
async function openHome(page: Page, baseUrl: string, server: { chatGpt: ChatGpt; targets: SetupInstallTargets; posts: string[] }) {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck:ui-mode', 'simple');
    window.open = () => null; // The window of the sign-in.
  });
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: prerequisites(server.chatGpt) }));
  await page.route(/\/api\/prereqs\//, (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === 'GET') return route.fulfill({ json: { starting: false, targets: server.targets } });
    server.posts.push(pathname);
    if (pathname.endsWith('/terminals/codex')) return route.fulfill({ json: { sessionName: 'reauth-stub' } });
    if (!pathname.endsWith('/installs/codex')) return route.abort();
    server.targets.codex = { block: null, job: RUNNING };
    return route.fulfill({ status: 202, json: server.targets.codex });
  });
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.goto(`${baseUrl}/`);
  const card = page.locator('[data-component="get-set-up-card"]');
  await expect(card).toBeVisible({ timeout: 20_000 });
  return card;
}

const targets = (): SetupInstallTargets =>
  Object.fromEntries(TARGETS.map((id) => [id, { block: BLOCKED.includes(id) ? 'unsupported-platform' : null, job: { state: 'idle' } }])) as unknown as SetupInstallTargets;

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

for (const width of [1440, 390]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 900 } });
    const picture = (page: Page, info: TestInfo, state: string) =>
      page.locator('[data-component="get-set-up-card"]').screenshot({ path: info.outputPath(`${width}-${state}.png`), animations: 'disabled' });

    test('from the offer to the sign-in', async ({ page }, info) => {
      const server = { chatGpt: 'missing' as ChatGpt, targets: targets(), posts: [] as string[] };
      const card = await openHome(page, dashboard.baseUrl, server);
      const row = card.locator('[data-setup-row="install-codex"]');
      await expect(row).toContainText('Continue with ChatGPT');
      await expect(row).toContainText('The account you use for ChatGPT');
      await expect(card).not.toContainText('Codex');
      await picture(page, info, 'offered');

      await row.getByRole('button', { name: 'Set up' }).click();
      await expect(row.getByLabel('installing')).toBeVisible();
      await expect(row.getByRole('button')).toHaveCount(0);
      await picture(page, info, 'installing');

      server.targets.codex.job = { state: 'waiting', trigger: 'button', startedAt: STARTED, reason: 'offline', retryAt: STARTED, missing: null };
      await expect(row).toContainText('No network. Overdeck tries again by itself.');
      await picture(page, info, 'no-network');

      server.targets.codex.job = {
        state: 'failed', trigger: 'button', startedAt: STARTED, finishedAt: STARTED,
        message: 'The install took longer than 15 minutes, so Overdeck stopped it.',
      };
      await expect(row).toContainText('The install did not finish');
      await picture(page, info, 'failed');

      await row.getByRole('button', { name: 'Try again' }).click();
      await expect(row.getByLabel('installing')).toBeVisible();
      server.chatGpt = 'installed';
      server.targets.codex.job = { state: 'succeeded', trigger: 'button', startedAt: STARTED, finishedAt: STARTED };
      const signIn = card.locator('[data-setup-row="sign-in"]');
      await expect(signIn).toContainText('Continue with ChatGPT');
      await expect(signIn).toContainText('The account you use for ChatGPT');
      await picture(page, info, 'sign-in');

      await signIn.getByRole('button', { name: 'Sign in' }).click();
      await expect.poll(() => server.posts).toEqual(['/api/prereqs/installs/codex', '/api/prereqs/installs/codex', '/api/prereqs/terminals/codex']);
      server.chatGpt = 'signed-in';
      await expect(signIn).toContainText('You are signed in with ChatGPT', { timeout: 15_000 });
      await expect(signIn.getByRole('button')).toHaveCount(0);
      await picture(page, info, 'signed-in');
    });

    test('without a working Codex there is no button', async ({ page }, info) => {
      const server = { chatGpt: 'missing' as ChatGpt, targets: targets(), posts: [] as string[] };
      server.targets.codex.block = 'unsupported-platform';
      const card = await openHome(page, dashboard.baseUrl, server);
      const row = card.locator('[data-setup-row="install-codex"]');
      await expect(row).toContainText('Overdeck cannot install this on this operating system.');
      await expect(row.getByRole('button')).toHaveCount(0);
      await picture(page, info, 'not-offered');
    });
  });
}
