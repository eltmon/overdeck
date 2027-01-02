// playwright-ci: exclude needs a Vite dev server on its own port and writes documentation pictures; see this file's header for its setup
/**
 * PAN-8570: the Grok models of an xAI key in the model pickers. Opens the model list of the Home composer and
 * of the New conversation dialog at 1440 and 390 px and writes
 * docs/screenshots/pan-8570/<stage>-<chat|dialog>-<1440|390>.png. The assertions run only for `after`;
 * `before` was taken on the code without the group and must not run again.
 *
 * The dashboard is never contacted. `wsTransport.ts` is replaced with a stub
 * module, so this needs a Vite dev server. Start one on an unused port first:
 *
 *   cd src/dashboard/frontend && npx vite --port 3957 --strictPort
 *   PAN_8570_BASE_URL=http://127.0.0.1:3957 PAN_8570_STAGE=after npx playwright test tests/pan-8570-xai-models.spec.ts
 *
 * Every `/api/**` call is routed to a stub, so nothing reaches the operator's
 * instance even though the dev server proxies /api to it. The harness decisions
 * come from the real policy (`src/lib/harness-policy.ts`).
 */
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test, type Locator, type Page } from '@playwright/test';
import { canUseHarness, POLICY_RUNTIME_NAMES } from '../../../lib/harness-policy.js';
import { pollStatusRoutes } from './fixtures/page-status.js';

const BASE_URL = process.env.PAN_8570_BASE_URL ?? 'http://127.0.0.1:3957';
const STAGE = process.env.PAN_8570_STAGE === 'before' ? 'before' : 'after';
const IMAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/screenshots/pan-8570');

const NO_ACCESS = 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.';

const grokBuild = (id: string, name: string, costPer1MTokens: number) =>
  ({ id, name, baseName: name, costPer1MTokens, harness: 'grok', effortLevels: ['low', 'medium', 'high', 'xhigh'] });
const xai = (id: string, name: string, costPer1MTokens: number) =>
  ({ id, name, costPer1MTokens, harness: 'pi' });

const CATALOG = {
  anthropic: [
    { id: 'claude-opus-5-6', name: 'Claude Opus 5.6 (1M context)', costPer1MTokens: 12 },
    { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6 (1M context)', costPer1MTokens: 6 },
  ],
  minimax: [{ id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash (1M context)', costPer1MTokens: 0.375 }],
  grok: [grokBuild('grok/grok-4.7', 'Grok 4.7', 4), grokBuild('grok/grok-4.6', 'Grok 4.6', 4)],
  // Before the change the server answered no `xai` list at all.
  ...(STAGE === 'before' ? {} : {
    xai: [
      xai('grok-5-beta', 'Grok 5 (beta) (576K context)', 2),
      xai('grok-4.7', 'Grok 4.7 (500K context)', 4),
      xai('grok-4.6', 'Grok 4.6 (500K context)', 4),
      xai('grok-4.5', 'Grok 4.5 (500K context)', 4),
      xai('grok-4.3', 'Grok 4.3 (1M context)', 1.875),
    ],
  }),
};
const MODEL_IDS = Object.values(CATALOG).flat().map((model) => model.id);
const DECISIONS = Object.fromEntries(MODEL_IDS.map((model) => [
  model,
  Object.fromEntries(POLICY_RUNTIME_NAMES.map((harness) => [harness, canUseHarness(harness, model, 'subscription')])),
]));

const SETTINGS = {
  models: {
    providers: { anthropic: true, openai: false, google: false, minimax: true, grok: true },
    default_conversation_model: 'claude-opus-5-6',
    provider_harnesses: {},
    provider_default_harnesses: { anthropic: 'claude-code', openai: 'codex', minimax: 'pi', grok: 'grok', xai: 'pi' },
    gemini_thinking_level: 3,
  },
  api_keys: {},
  tracker_keys: {},
  tts: { enabled: false, mutedIssues: [] },
};

async function stubDashboard(page: Page): Promise<void> {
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
    '**/api/settings': SETTINGS,
    '**/api/settings/available-models': CATALOG,
    '**/api/settings/openrouter/models': { models: [], favorites: [] },
    '**/api/settings/harness-policy**': { decisions: DECISIONS },
    '**/api/settings/model-access': { unavailable: { 'grok-5-beta': NO_ACCESS } },
    '**/api/settings/claude-auth': { loggedIn: true, hasAnthropicApiKey: false },
  };
  for (const [url, json] of Object.entries(stubs)) await page.route(url, (route) => route.fulfill({ json }));
  await pollStatusRoutes(page);
}

async function openHome(page: Page): Promise<void> {
  await stubDashboard(page);
  await page.goto(`${BASE_URL}/`);
  await expect(page.getByText('Connecting to the dashboard…')).toHaveCount(0, { timeout: 15_000 });
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
}

/** Scrolls every scrolling part of `list` to its end, where the new group is. */
async function scrollToEnd(list: Locator): Promise<void> {
  await list.evaluate((root) => {
    for (const element of [root, ...root.querySelectorAll('*')]) element.scrollTop = element.scrollHeight;
  });
}

test.use({ storageState: { cookies: [], origins: [] }, deviceScaleFactor: 2 });
test.beforeAll(() => mkdir(IMAGE_DIR, { recursive: true }));

for (const width of [1440, 390] as const) {
  test(`the model list of the Home composer at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openHome(page);

    await page.getByTestId('home-composer-model').getByRole('button').click();
    const list = page.getByRole('dialog', { name: 'Choose a model' });
    await expect(list.getByRole('button', { name: /MiniMax M3\.1 Flash/ })).toBeVisible();
    const noAccess = list.getByRole('button', { name: /^Grok 5 \(beta\)/ });
    if (STAGE === 'after') await expect(noAccess).toContainText(NO_ACCESS);
    await scrollToEnd(list);
    await page.screenshot({ path: `${IMAGE_DIR}/${STAGE}-chat-${width}.png`, animations: 'disabled' });

    if (STAGE === 'before') return;
    await expect(list.getByText('xAI API (Grok)').first()).toBeVisible();
    await expect(noAccess).toBeDisabled();
  });

  test(`the model list of the New conversation dialog at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openHome(page);
    // The app's own module instance, so its dialog host renders the dialog.
    await page.evaluate(async (path) => {
      const store = await import(/* @vite-ignore */ path) as { openNewConversationDialog: () => void };
      store.openNewConversationDialog();
    }, '/src/components/newConversation/newConversationDialogStore.ts');

    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /^Model/ }).click();
    const last = dialog.getByRole('button', { name: STAGE === 'before' ? /^Grok 4\.6/ : /^Grok 4\.3/ });
    await expect(last).toBeAttached();
    const noAccess = dialog.getByRole('button', { name: /^Grok 5 \(beta\)/ });
    if (STAGE === 'after') await expect(noAccess).toContainText(NO_ACCESS);
    await last.scrollIntoViewIfNeeded();
    await scrollToEnd(dialog.locator('[class*="pickerDropdown"]'));
    await page.screenshot({ path: `${IMAGE_DIR}/${STAGE}-dialog-${width}.png`, animations: 'disabled' });

    if (STAGE === 'before') return;
    await expect(dialog.getByText('xAI API (Grok)')).toBeVisible();
    await expect(noAccess).toBeDisabled();
  });
}
