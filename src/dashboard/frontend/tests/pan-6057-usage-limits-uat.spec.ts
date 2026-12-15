// playwright-ci: exclude not run in CI before PAN-6567; see this file's header for its setup
/**
 * PAN-6057 WI-36: UAT screenshots of the usage-limit surfaces.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME`, never
 * the operator's live dashboard). `npm run build` first: the fixture serves
 * the built frontend from `dist`. The hold comes from the server's own
 * `OVERDECK_USAGE_LIMIT_HOLD_FIXTURE` path (a copy of
 * tests/fixtures/usage-limit-hold/codex-limited.json with times moved to
 * now); plan usage is seeded through the snapshot cache with `/ws/rpc`
 * closed; conversations are route-mocked. No real data appears.
 *
 * Set PAN_6057_SCREENSHOTS=<dir> to save the eight PNGs.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { PlanUsageSnapshot, UsageLimitHoldEntry } from '@overdeck/contracts';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

test.setTimeout(180_000);

const SCREENSHOT_DIR = process.env.PAN_6057_SCREENSHOTS;
const NOW = Date.now();
const inMinutes = (m: number) => new Date(NOW + m * 60_000).toISOString();
const HOLD_FIXTURE = fileURLToPath(new URL('../../../../tests/fixtures/usage-limit-hold/codex-limited.json', import.meta.url));

function window(id: string, kind: 'session' | 'weekly', label: string, usedPercent: number, resetsAt: string, limitReached = false) {
  return { id, kind, label, shortLabel: kind === 'session' ? '5h' : 'Wk', usedPercent, resetsAt, windowMinutes: kind === 'session' ? 300 : 10080, modelScope: null, limitReached };
}

function account(provider: 'claude' | 'codex', key: string, windows: ReturnType<typeof window>[]) {
  return {
    key, provider, label: key.endsWith('native') ? `${provider === 'claude' ? 'Claude Code' : 'Codex'} sign-in` : key.split(':').pop(), email: null,
    isNative: key.endsWith('native'), plan: provider === 'claude' ? 'Max' : 'Pro', status: 'ok', error: null, stale: false, source: 'oauth',
    checkedAt: inMinutes(-1), lastGoodAt: inMinutes(-1), windows, credits: null, breakdown: [], routingRank: null,
  };
}

/** Claude near its weekly limit (84 %), Codex's 5-hour window used up — or, with `claudeOut`, Claude used up and Codex free. */
function planUsage(claudeOut = false): PlanUsageSnapshot {
  const claudeWindows = [window('session', 'session', '5-hour', 40, inMinutes(150)), window('weekly', 'weekly', 'Weekly', claudeOut ? 100 : 84, inMinutes(60 * 30), claudeOut)];
  const codexWindows = claudeOut
    ? [window('session', 'session', '5-hour', 12, inMinutes(200)), window('weekly', 'weekly', 'Weekly', 30, inMinutes(60 * 50))]
    : [window('session', 'session', '5-hour', 100, inMinutes(120), true), window('weekly', 'weekly', 'Weekly', 61, inMinutes(60 * 50))];
  return {
    generatedAt: new Date(NOW).toISOString(), refreshMinutes: 5, claudePolling: true,
    providers: [
      { id: 'claude', name: 'Claude', plan: 'Max', planLong: 'Claude Max 20x', manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native',
        accounts: [account('claude', 'claude:native', claudeWindows), account('claude', 'claude:pool:work', [window('weekly', 'weekly', 'Weekly', 52, inMinutes(60 * 30))])] },
      { id: 'codex', name: 'Codex', plan: 'Pro', planLong: 'ChatGPT Pro', manageUsageUrl: 'https://chatgpt.com/#settings/Usage', activeAccountKey: 'codex:native',
        accounts: [account('codex', 'codex:native', codexWindows)] },
    ],
  } as unknown as PlanUsageSnapshot;
}

function conversation(id: number, name: string, title: string, harness: string, model: string, contextUsage: Record<string, unknown>) {
  return {
    id, name, tmuxSession: `conv-${name}`, status: 'active', cwd: '/home/user/Projects/demo', issueId: null, createdAt: inMinutes(-300), endedAt: null,
    lastAttachedAt: null, claudeSessionId: null, title, titleSource: 'manual', titleSeed: title, totalCost: 4.2, totalTokens: 0, archivedAt: null,
    model, effort: null, forkStatus: null, forkError: null, harness, deliveryMethod: null, spawnError: null, handoffDocPath: null,
    handoffTargetConvId: null, forkFallbackReason: null, clearedToConvId: null, forkRequest: null, forkRetryCount: 0, sessionAlive: true,
    contextUsage, branch: null, isWorktree: false, pendingInputCount: 0, pendingInputKinds: [], transcriptMissing: false, needsTerminal: false,
    lastActivityAt: inMinutes(-90), isWorking: false,
  };
}

const idleLarge = { activeBytes: 0, estimatedTokens: 250_000, contextWindow: 1_000_000, percentUsed: 25, lastModel: null, lastEffort: null, lastTurnAt: inMinutes(-90) };
const small = { activeBytes: 0, estimatedTokens: 123_000, contextWindow: 400_000, percentUsed: 31, lastModel: null, lastEffort: null, lastTurnAt: inMinutes(-5) };
const CONVERSATIONS = [
  conversation(6101, 'spark-run', 'Spark run', 'codex', 'gpt-5.3-codex-spark', small),
  conversation(6102, 'team-codex', 'Team Codex', 'codex', 'gpt-5.6', small),
  conversation(6103, 'opus-big', 'Plan usage widget', 'claude-code', 'claude-opus-5-5', idleLarge),
];

async function install(page: Page, opts: { claudeOut?: boolean } = {}): Promise<void> {
  const entry = { data: { sequence: 1, timestamp: new Date(NOW).toISOString(), issues: [], agents: [], planUsage: planUsage(opts.claudeOut) }, timestamp: new Date(NOW).toISOString() };
  await page.addInitScript((cache) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(cache)), entry);
  await page.route('**/api/**', (route) => (route.request().method() === 'GET' ? route.fallback() : route.fulfill({ status: 204 })));
  await page.route('**/api/conversations/*/messages*', (route) => {
    const key = decodeURIComponent(/conversations\/([^/?]+)\/messages/.exec(route.request().url())?.[1] ?? '');
    const conv = CONVERSATIONS.find((c) => c.name === key || String(c.id) === key);
    const messages = [
      { id: 'u1', role: 'user', text: 'Add the near-limit warnings to the plan usage widget.', createdAt: inMinutes(-95), sequence: 1 },
      { id: 'a1', role: 'assistant', text: 'I read the widget and the alerts service. The warnings go into the activity log and Needs you.', createdAt: inMinutes(-92), completedAt: inMinutes(-91), sequence: 2 },
    ];
    return route.fulfill({ json: { messages, workLog: [], streaming: false, contextUsage: conv?.contextUsage ?? small } });
  });
  for (const conv of CONVERSATIONS) {
    await page.route(`**/api/conversations/${conv.id}`, (route) => route.fulfill({ json: conv }));
  }
  await page.route('**/api/conversations', (route) => route.fulfill({ json: CONVERSATIONS }));
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function shot(page: Page, name: string, locator = page.locator('body')): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  await locator.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`) });
}

let dashboard: IsolatedDashboard;

test.beforeAll(async () => {
  if (SCREENSHOT_DIR) mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const home = mkdtempSync(path.join(tmpdir(), 'overdeck-pan-6057-uat-'));
  writeFileSync(path.join(home, 'config.yaml'), [
    'models:',
    '  default_conversation_model: claude-opus-5-5',
    'usage:',
    '  fallback_model: gpt-5.6',
    '  warn_percent: 80',
    '',
  ].join('\n'));
  // The committed fixture with its times moved to now: the Codex reset in 2 h, the agent's in 2 days.
  const entries = JSON.parse(readFileSync(HOLD_FIXTURE, 'utf8')) as UsageLimitHoldEntry[];
  const shifted = entries.map((e, i) => ({ ...e, since: inMinutes(-30 + i), resetsAt: e.resetsAt === null ? null : inMinutes(i === 0 ? 120 : 60 * 48) }));
  const holdPath = path.join(home, 'usage-limit-hold-fixture.json');
  writeFileSync(holdPath, JSON.stringify(shifted));
  dashboard = await startIsolatedDashboard({ home, env: { OVERDECK_USAGE_LIMIT_HOLD_FIXTURE: holdPath } });
});

test.afterAll(async () => {
  await dashboard?.stop();
});

test.use({ viewport: { width: 1600, height: 1000 } });

test('Codex limit card and Limited row (uat-evidence.ac1)', async ({ page }) => {
  await install(page);
  await page.goto(`${dashboard.baseUrl}/conv/6101`);
  const card = page.locator('[data-component="usage-limit-reached-card"]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText('Usage limit reached');
  await expect(card).toContainText(/Resets at \d{1,2}:\d{2} [AP]M/);
  await shot(page, '1-codex-limit-card', card);
  await expect(page.getByTestId('usage-limit-mark').first()).toBeVisible({ timeout: 15_000 });
  await shot(page, '3-limited-row');
});

test('ChatGPT workspace-cap card', async ({ page }) => {
  await install(page);
  await page.goto(`${dashboard.baseUrl}/conv/6102`);
  const card = page.locator('[data-component="usage-limit-reached-card"]');
  await expect(card).toContainText('ChatGPT usage limit reached', { timeout: 30_000 });
  await shot(page, '2-workspace-cap-card', card);
});

test('near-limit Needs-you row', async ({ page }) => {
  await install(page);
  await page.goto(`${dashboard.baseUrl}/activity`);
  const activityTab = page.getByTestId('activity-feed-tab');
  await activityTab.getByRole('tab', { name: 'Needs you' }).click({ timeout: 30_000 });
  await expect(activityTab.getByTestId('plan-usage-alert-card').first()).toBeVisible({ timeout: 30_000 });
  await shot(page, '4-near-limit-needs-you');
});

test('/usage-limits banner and composer readout', async ({ page }) => {
  await install(page);
  await page.goto(`${dashboard.baseUrl}/conv/6103`);
  const readout = page.getByTestId('limits-readout');
  await expect(readout).toBeVisible({ timeout: 30_000 });
  await readout.click();
  await expect(page.getByTestId('limits-readout-panel')).toBeVisible();
  await shot(page, '6-composer-readout');
  await page.keyboard.press('Escape');
  const editor = page.locator('[contenteditable="true"]').last();
  await editor.click();
  await page.keyboard.type('/usage-limits');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('usage-limits-banner')).toBeVisible({ timeout: 15_000 });
  await shot(page, '5-usage-limits-banner');
});

test('fallback model banner', async ({ page }) => {
  await install(page, { claudeOut: true });
  await page.goto(`${dashboard.baseUrl}/`);
  await expect(page.getByTestId('fallback-model-notice')).toBeVisible({ timeout: 30_000 });
  // The draft's default model loads after the first paint; the fallback must survive it.
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('fallback-model-notice')).toContainText('Using gpt-5.6');
  await expect(page.getByTestId('home-composer-model')).toContainText(/gpt-5\.6/i);
  await shot(page, '7-fallback-banner');
});

test('Settings limit card (uat-evidence.ac2)', async ({ page }) => {
  await install(page);
  await page.goto(`${dashboard.baseUrl}/settings#usage`);
  const card = page.getByTestId('usage-limit-settings');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.scrollIntoViewIfNeeded();
  await expect(card).toContainText('When a limit is near or reached');
  await shot(page, '8-settings-card', card);
});
