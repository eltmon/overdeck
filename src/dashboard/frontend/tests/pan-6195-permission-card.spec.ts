/**
 * Careful-read permission prompts answer inline from the conversation card
 * (PAN-6195). Runs against an **isolated** dashboard (its own temp
 * `OVERDECK_HOME`, never the operator's live dashboard on :3011).
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 *
 * Test A and Test B load `/flywheel` (the Flywheel page's embedded
 * conversation column) with `/ws/rpc` closed and the conversation-specific
 * requests routed to fixtures; everything else the page needs is answered
 * by the real isolated server, the same as `pan-5283-flywheel-board.spec.ts`.
 * Test C loads the standalone conversation popout.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { pollNeedsYouRoutes } from './fixtures/needs-you-feeds.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';

test.setTimeout(120_000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Resolved from the repo root, not cwd, so the PNGs land in docs/screenshots/.
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');
const SHOT_DIR = path.join(REPO_ROOT, 'docs', 'screenshots', 'pan-6195');
const FLYWHEEL_STATUS = JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'flywheel-board-status.json'), 'utf8'));

const FLYWHEEL_CONVERSATION = {
  id: 42,
  name: 'conv-flywheel',
  tmuxSession: 'conv-flywheel',
  status: 'active',
  cwd: '/repos/overdeck',
  sessionAlive: true,
  harness: 'claude-code',
};

// The operator's prompt: a 4-row `while read … done < <(awk …)` loop with
// Claude Code 2.1.336's "can't be sure" safety reason.
const CARELESS_READ_PERMISSION = {
  signature: 'Bash command::careless-read::1:Yes|2:No',
  answerable: true,
  agentLabel: 'Main agent',
  agentKey: 'main',
  toolName: 'Bash',
  header: 'Bash command',
  clipped: false,
  inputPreview: null,
  detailLines: [
    'while read -r f; do',
    'rm -f "$f"',
    "done < <(awk '{print $1}' list.txt)",
    'Clean up stale files from list',
  ],
  reason: "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal.",
  options: [{ choice: 'allow-once', label: 'Yes' }, { choice: 'deny', label: 'No' }],
  since: '2026-12-06T00:00:00.000Z',
};

const CLIPPED_PERMISSION = {
  ...CARELESS_READ_PERMISSION,
  signature: 'Bash command::clipped::1:Yes|2:No',
  header: null,
  clipped: true,
};

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  dashboard = await startIsolatedDashboard();
});

test.afterAll(async () => {
  await dashboard?.stop();
});

/** Route every conversation request the embedded flywheel panel makes. */
async function routeFlywheelConversation(page: Page, pendingPermission: unknown): Promise<void> {
  await pollNeedsYouRoutes(page);
  await page.route('**/api/flywheel/status', (route) => route.fulfill({ json: FLYWHEEL_STATUS }));
  await page.route('**/api/conversations/conv-flywheel', (route) => route.fulfill({ json: FLYWHEEL_CONVERSATION }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({
    json: [{ name: 'conv-flywheel', title: 'Flywheel', pendingPermission }],
  }));
  await page.route('**/api/conversations/conv-flywheel/**', (route) => {
    const url = route.request().url();
    if (url.includes('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    return route.fulfill({ json: [] });
  });
  await seedEmptySnapshot(page);
  // A fresh context has no WS credential on the isolated server; close it so
  // the page never waits on a bootstrap that cannot succeed.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

test('Test A: a reason-bearing multi-line prompt renders inline on /flywheel', async ({ browser }) => {
  const page = await browser.newPage();
  await routeFlywheelConversation(page, CARELESS_READ_PERMISSION);
  await page.goto(`${dashboard.baseUrl}/flywheel`, { waitUntil: 'domcontentloaded' });

  const card = page.getByTestId('conversation-permission-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toHaveAttribute('data-permission-view', 'inline');
  await expect(page.getByTestId('permission-command')).toContainText('awk');
  await expect(page.getByTestId('permission-reason')).toHaveText(CARELESS_READ_PERMISSION.reason);
  await expect(card.getByRole('button', { name: 'Allow once', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Deny', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Open terminal' })).toBeVisible();

  await page.waitForTimeout(500);
  await card.screenshot({ path: path.join(SHOT_DIR, 'flywheel-inline-careful-read.png') });
  await page.context().close();
});

test('Test B: a clipped prompt offers Open terminal, which selects the Terminal tab', async ({ browser }) => {
  const page = await browser.newPage();
  await routeFlywheelConversation(page, CLIPPED_PERMISSION);
  await page.goto(`${dashboard.baseUrl}/flywheel`, { waitUntil: 'domcontentloaded' });

  const card = page.getByTestId('conversation-permission-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toHaveAttribute('data-permission-view', 'terminal');
  await expect(card).toContainText('taller than the terminal screen');
  await expect(card.getByRole('button', { name: 'Allow once', exact: true })).toHaveCount(0);

  await page.waitForTimeout(500);
  await card.screenshot({ path: path.join(SHOT_DIR, 'flywheel-clipped-open-terminal.png') });

  await card.getByRole('button', { name: 'Open terminal' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal' })).toHaveAttribute('aria-selected', 'true');
  await page.context().close();
});

test('Test C: /popout/conversation/42 renders the inline card', async ({ browser }) => {
  const page = await browser.newPage();
  await page.route('**/api/conversations/42', (route) => route.fulfill({
    json: { ...FLYWHEEL_CONVERSATION, id: 42, name: 'conv-flywheel' },
  }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({
    json: [{ name: 'conv-flywheel', title: 'Flywheel', pendingPermission: CARELESS_READ_PERMISSION }],
  }));
  await page.route('**/api/conversations/conv-flywheel/**', (route) => {
    const url = route.request().url();
    if (url.includes('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false } });
    return route.fulfill({ json: [] });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
  await page.goto(`${dashboard.baseUrl}/popout/conversation/42`, { waitUntil: 'domcontentloaded' });

  const card = page.getByTestId('conversation-permission-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toHaveAttribute('data-permission-view', 'inline');
  await expect(page.getByTestId('permission-reason')).toHaveText(CARELESS_READ_PERMISSION.reason);

  await page.waitForTimeout(500);
  await card.screenshot({ path: path.join(SHOT_DIR, 'conversation-popout-inline-careful-read.png') });
  await page.context().close();
});
