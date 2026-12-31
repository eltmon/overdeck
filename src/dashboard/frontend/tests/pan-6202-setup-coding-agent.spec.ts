/**
 * Home with no Claude Code (PAN-6202 WI-10): the Get set up card and the
 * quiet strip accept any coding agent, or none.
 *
 *   - A: Codex signed in, no Claude Code, the seeded Claude default model →
 *     the strip, naming the default model's missing coding agent.
 *   - B: no coding agent installed → the card, with an info note (not a
 *     failure) and one Install button for each of the four coding agents.
 *   - C: Claude Code installed but signed out → the card, with the Claude
 *     sign-in row.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard on :3011), as pan-6033-home-sheet.spec.ts
 * does. `npm run build` first: the fixture serves the built frontend from
 * `dist`. `/api/prerequisites` is routed to each case's fixture.
 *
 * Set PAN_6202_SCREENSHOTS=<dir> to also save a screenshot of each case
 * (used for visual review; nothing is written by default).
 */

import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(120_000);

const SCREENSHOT_DIR = process.env.PAN_6202_SCREENSHOTS;

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
}

type AgentId = 'claude' | 'codex' | 'pi' | 'opencode';
type SignIn = 'ok' | 'missing' | 'unchecked';

const AGENTS: Record<AgentId, { harness: string; label: string; shortLabel: string; install: string; signInCommands: string[] }> = {
  claude: { harness: 'claude-code', label: 'Claude Code', shortLabel: 'Claude', install: 'curl -fsSL https://claude.ai/install.sh | bash', signInCommands: ['claude', '/login'] },
  codex: { harness: 'codex', label: 'Codex', shortLabel: 'Codex', install: 'npm install -g @openai/codex', signInCommands: ['codex login'] },
  pi: { harness: 'pi', label: 'Pi', shortLabel: 'Pi', install: 'npm install -g @earendil-works/pi-coding-agent', signInCommands: [] },
  opencode: { harness: 'opencode', label: 'OpenCode', shortLabel: 'OpenCode', install: 'npm install -g opencode-ai@latest', signInCommands: [] },
};

function prerequisites(
  state: 'ready' | 'needs-sign-in' | 'none-installed',
  signInHarness: string | null,
  agents: Partial<Record<AgentId, SignIn>>,
) {
  const ids = Object.keys(AGENTS) as AgentId[];
  return {
    platform: 'linux',
    allRequiredFound: true,
    checks: [
      { id: 'git', name: 'git', required: true, purpose: 'p', found: true, version: '2.40', install: { linux: '', mac: '', win: '' } },
      { id: 'tmux', name: 'tmux', required: false, purpose: 'p', found: true, version: '3.3', install: { linux: '', mac: '', win: '' } },
      { id: 'docker', name: 'Docker', required: false, purpose: 'p', found: true, version: '27', install: { linux: '', mac: '', win: '' } },
      ...ids.map((id) => ({
        id,
        name: AGENTS[id].label,
        required: false,
        purpose: 'p',
        found: id in agents,
        version: id in agents ? '1.0' : null,
        install: { linux: AGENTS[id].install, mac: AGENTS[id].install, win: AGENTS[id].install },
      })),
    ],
    auth: { claude: { ok: agents.claude === 'ok', detail: 'Not signed in' }, gh: { installed: true, ok: true } },
    backend: { name: 'herdr', available: true, reason: null },
    memory: { availableGb: 31.2, warnGb: 4, low: false },
    codingAgents: {
      state,
      defaultModel: 'claude-sonnet-5-5',
      defaultHarness: 'claude-code',
      signInHarness,
      agents: ids.map((id) => {
        const installed = id in agents;
        const signIn: SignIn = agents[id] ?? 'unchecked';
        return {
          harness: AGENTS[id].harness,
          label: AGENTS[id].label,
          shortLabel: AGENTS[id].shortLabel,
          prerequisiteId: id,
          installed,
          signIn,
          signInDetail: signIn === 'missing' ? 'Not signed in' : signIn === 'ok' ? 'Signed in' : null,
          signInCommands: signIn === 'missing' ? AGENTS[id].signInCommands : [],
          signInHint: null,
          ready: installed && signIn !== 'missing',
        };
      }),
    },
  };
}

const CASES = {
  A: prerequisites('ready', null, { codex: 'ok' }),
  B: prerequisites('none-installed', null, {}),
  C: prerequisites('needs-sign-in', 'claude-code', { claude: 'missing' }),
};

async function openHome(page: Page, mode: 'simple' | 'advanced', report: unknown): Promise<void> {
  await page.addInitScript((uiMode) => {
    localStorage.setItem('overdeck:ui-mode', uiMode);
  }, mode);
  await page.route('**/api/prerequisites*', (route) => route.fulfill({ json: report }));
  await page.route('**/api/metrics/summary', (route) => route.fulfill({ json: { today: { totalCost: 0 } } }));
  await page.route('**/api/issues/resource-allocated*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/registered-projects', (route) => route.fulfill({
    json: [{ key: 'overdeck', name: 'overdeck', path: '/home/user/Projects/overdeck' }],
  }));
  await page.route('**/api/registry/features', (route) => route.fulfill({ json: { entries: [] } }));
  await page.route('**/api/conversations', (route) => route.fulfill({ json: [] }));
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByRole('heading', { level: 1, name: 'How can I help you?' })).toBeVisible({ timeout: 20_000 });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.describe('PAN-6202 Home setup with any coding agent, or none', () => {
  test('A: Codex only keeps the strip and names the default model\'s coding agent', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await openHome(page, 'simple', CASES.A);
    const strip = page.getByTestId('home-setup-strip');
    await expect(strip).toBeVisible({ timeout: 10_000 });
    await expect(strip).toContainText('Default model needs');
    await expect(page.locator('[data-component="get-set-up-card"]')).toHaveCount(0);
    await screenshot(page, 'case-a-codex-only');
    await context.close();
  });

  test('B: no coding agent shows the card with an info note, not a failure', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await openHome(page, 'simple', CASES.B);
    const card = page.locator('[data-component="get-set-up-card"]');
    await expect(card).toBeVisible({ timeout: 10_000 });
    const label = card.getByText('Agents need a coding agent', { exact: false });
    await expect(label).toBeVisible();
    const row = label.locator('xpath=..');
    await expect(row.locator('[aria-label="note"]')).toHaveCount(1);
    await expect(row.locator('[aria-label="to do"]')).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Install' })).toHaveCount(4);
    await expect(card.locator('code')).toHaveCount(0);
    await expect(page.getByTestId('home-setup-strip')).toHaveCount(0);
    await screenshot(page, 'case-b-no-agent');
    await context.close();
  });

  test('C: a signed-out Claude Code shows the card with the Claude sign-in row', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await openHome(page, 'advanced', CASES.C);
    const card = page.locator('[data-component="get-set-up-card"]');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(card).toContainText('Log in to Claude Code');
    await expect(card.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await screenshot(page, 'case-c-claude-signed-out');
    await context.close();
  });
});
