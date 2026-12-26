// playwright-ci: exclude needs a Vite dev server on its own port and writes documentation pictures; see this file's header for its setup
/**
 * PAN-7431: Gemini models run only through Antigravity. Opens the New
 * conversation dialog and Settings → Providers with a Gemini model, asserts the
 * offered harnesses, and writes docs/images/pan-7431/*.png.
 *
 * The dashboard is never contacted. `wsTransport.ts` is replaced with a stub
 * module, so this needs a Vite dev server. Start one on an unused port first:
 *
 *   cd src/dashboard/frontend && npx vite --port 3931 --strictPort
 *   PAN_7431_BASE_URL=http://127.0.0.1:3931 npx playwright test tests/pan-7431-gemini-antigravity.spec.ts
 *
 * Every `/api/**` call is routed to a stub, so nothing reaches the operator's
 * instance even though the dev server proxies /api to it. The harness decisions
 * come from the real policy (`src/lib/harness-policy.ts`).
 */
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Page } from '@playwright/test';
import { canUseHarness, POLICY_RUNTIME_NAMES } from '../../../lib/harness-policy.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const BASE_URL = process.env.PAN_7431_BASE_URL ?? 'http://127.0.0.1:3931';
const IMAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/images/pan-7431');
const REASON = 'Gemini models run only through Antigravity. Select the Antigravity harness.';

const CATALOG = {
  anthropic: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5 (1M context)', costPer1MTokens: 12 }],
  google: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon (1M context) — Antigravity', baseName: 'Gemini 4 Neon (1M context)', costPer1MTokens: 9, harness: 'antigravity' },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (1M context) — Antigravity', baseName: 'Gemini 4 Hydrogen (1M context)', costPer1MTokens: 4.5, harness: 'antigravity' },
  ],
};
const MODEL_IDS = Object.values(CATALOG).flat().map((model) => model.id);
const DECISIONS = Object.fromEntries(MODEL_IDS.map((model) => [
  model,
  Object.fromEntries(POLICY_RUNTIME_NAMES.map((harness) => [harness, canUseHarness(harness, model, 'subscription')])),
]));

function settings(googleHarness: string) {
  return {
    models: {
      providers: { anthropic: true, openai: false, google: true },
      default_conversation_model: 'claude-opus-5-5',
      provider_harnesses: googleHarness ? { google: googleHarness } : {},
      provider_default_harnesses: { anthropic: 'claude-code', openai: 'codex', google: 'antigravity' },
      gemini_thinking_level: 3,
    },
    api_keys: {},
    tracker_keys: {},
    tts: { enabled: false, mutedIssues: [] },
  };
}

async function stubDashboard(page: Page, googleHarness = ''): Promise<void> {
  const snapshot = {
    sequence: 1, specialists: [], channelPermissionRequests: [], timestamp: new Date().toISOString(),
    issues: [], agents: [], derivedIssueStates: [], backendPanes: [],
  };
  await page.route('**/src/lib/wsTransport.ts*', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `
const transport = {
  request: async () => (${JSON.stringify(snapshot)}),
  requestStream: async () => undefined,
  subscribe: () => () => undefined,
  dispose: () => undefined,
};
export function getTransport() { return transport; }
export function resetTransport() {}
export function ensureDashboardSession() { return Promise.resolve(); }
export async function dashboardMutationJsonHeaders() { return { 'Content-Type': 'application/json' }; }
export class WsTransport {}
export class DashboardSessionUnauthorizedError extends Error {}
export class DashboardPairingError extends Error {}
export const makePanRpcClient = undefined;
export const RECONNECT_BASE_DELAY_MS = 500;
export const RECONNECT_MAX_DELAY_MS = 10000;
export function rpcUrlWithPath(path) { return 'ws://' + location.host + path; }
export function reconnectBackoffDelayMs() { return RECONNECT_MAX_DELAY_MS; }
export function outageLogFor() { return { record: () => undefined }; }
`,
  }));
  // A page part whose data is not stubbed below shows its own error state.
  await page.route('**/api/**', (route) => route.fulfill({ status: 404, json: { error: 'not stubbed' } }));
  const stubs: Record<string, unknown> = {
    '**/api/conversations': [],
    '**/api/orders': { books: [] },
    '**/api/specialists': { projects: [] },
    '**/api/costs/**': { events: [], eventsByIssue: {}, issues: [], totalCost: 0 },
    '**/api/version': { version: 'test' },
    '**/api/voice/settings': {},
    '**/api/tracker-status': { primary: 'github', configured: [] },
    '**/api/registered-projects': [{ key: 'demo', name: 'Demo', path: '/home/me/demo' }],
    '**/api/cloister/status': { running: false, lastCheck: null, summary: { active: 0, stale: 0, warning: 0, stuck: 0, total: 0 }, agentsNeedingAttention: [] },
    '**/api/effort/default**': { effort: 'high', source: 'default', requested: 'high', clamped: false },
    '**/api/skills/overrides**': { skills: [], packs: [] },
    '**/api/settings': settings(googleHarness),
    '**/api/settings/available-models': CATALOG,
    '**/api/settings/openrouter/models': { models: [], favorites: [] },
    '**/api/settings/harness-policy**': { decisions: DECISIONS },
    '**/api/settings/claude-auth': { loggedIn: true, hasAnthropicApiKey: false },
    '**/api/settings/antigravity-auth': {
      installed: true, signedIn: true, setting: 'auto', method: 'google-sign-in', ready: true, error: null, keyringUnavailable: null, autoFallback: null,
    },
  };
  for (const [url, json] of Object.entries(stubs)) await page.route(url, (route) => route.fulfill({ json }));
  await pollStatusRoutes(page);
}

async function freezeAnimations(page: Page): Promise<void> {
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
}

test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
test.beforeAll(() => mkdir(IMAGE_DIR, { recursive: true }));

test('the New conversation dialog offers only Antigravity for a Gemini model', async ({ page }) => {
  await stubDashboard(page);
  await page.goto(`${BASE_URL}/command-deck`);
  await expect(page.getByText('Connecting to the dashboard…')).toHaveCount(0, { timeout: 15_000 });
  await freezeAnimations(page);
  // The app's own module instance, so its dialog host renders the dialog.
  await page.evaluate(async (path) => {
    const store = await import(/* @vite-ignore */ path) as { openNewConversationDialog: () => void };
    store.openNewConversationDialog();
  }, '/src/components/newConversation/newConversationDialogStore.ts');

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^Model/ }).click();
  await dialog.getByRole('button', { name: /Gemini 4 Neon/ }).click();
  const harness = dialog.getByRole('button', { name: /^Harness/ });
  await expect(harness).toContainText('Antigravity');
  await harness.click();
  await expect(dialog.getByTitle(REASON)).toHaveCount(POLICY_RUNTIME_NAMES.length - 1);
  for (const option of await dialog.getByTitle(REASON).all()) await expect(option).toBeDisabled();
  const antigravity = dialog.getByTitle('Google Antigravity CLI over ACP (Gemini models)');
  await expect(antigravity).toBeEnabled();
  await antigravity.scrollIntoViewIfNeeded();
  await dialog.screenshot({ path: `${IMAGE_DIR}/new-conversation.png`, animations: 'disabled' });
});

test('Settings → Providers offers only Antigravity for Google and names a saved other harness', async ({ page }) => {
  await stubDashboard(page, 'pi');
  await page.goto(`${BASE_URL}/settings#providers`);
  await page.getByRole('button', { name: 'Expand Google details' }).click({ timeout: 10_000 });
  await freezeAnimations(page);

  const google = page.locator('#provider-google');
  const select = google.locator('label', { hasText: 'Default harness' }).locator('select');
  await expect(select).toHaveValue('pi');
  await expect(select.locator('option:not([disabled])')).toHaveText(['Default (Antigravity)', 'Antigravity (recommended)']);
  await expect(select.locator('option[disabled]')).toHaveText(/\(not allowed\)$/);
  await expect(google.getByText(REASON)).toBeVisible();
  await expect(google.getByRole('option', { name: 'Automatic (Google sign-in, then Agent Platform)' })).toBeAttached();
  await google.scrollIntoViewIfNeeded();
  await google.screenshot({ path: `${IMAGE_DIR}/providers.png`, animations: 'disabled' });
});
