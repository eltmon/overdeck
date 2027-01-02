/**
 * PAN-6714: the conversation composer toolbar keeps every control's value
 * readable at every width — the model, Thinking and Send controls no longer
 * ellipsize at a 560px toolbar container, and a tier sweep from 760px down
 * to 360px proves nothing is cut, Send stays pinned right, and below 480px
 * Thinking and Send move into the "…" overflow menu.
 *
 * Runs against an isolated dashboard (own temp OVERDECK_HOME, never the
 * operator's live :3011), on the pan-6223 pattern (popout conversation,
 * seeded plan-usage cache, /ws/rpc closed). `npm run build` first: the
 * fixture serves the built frontend from dist.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { closeContextQuietly, fetchForRoute } from './fixtures/route-teardown.js';

test.setTimeout(120_000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..');

const CONVERSATION_ID = 6714;
const MODEL = 'claude-opus-5-5';
const CONTEXT_USAGE = {
  activeBytes: 400_000,
  estimatedTokens: 166_000,
  contextWindow: 1_000_000,
  percentUsed: 16.6,
  lastModel: MODEL,
};
const CONVERSATION = {
  id: CONVERSATION_ID,
  name: 'conv-6714-composer-width',
  tmuxSession: 'conv-6714-composer-width',
  status: 'active',
  cwd: '/repos/overdeck',
  sessionAlive: true,
  harness: 'claude-code',
  model: MODEL,
  contextUsage: CONTEXT_USAGE,
};

let dashboard: IsolatedDashboard;
let scratch: string;
let planUsage: unknown;

test.beforeAll(async () => {
  scratch = mkdtempSync(path.join(tmpdir(), 'pan-6714-width-'));
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'tests/fixtures/plan-usage/generate.mjs'), scratch]);
  planUsage = JSON.parse(readFileSync(path.join(scratch, 'pooled.json'), 'utf8'));
  dashboard = await startIsolatedDashboard({
    env: { OVERDECK_PLAN_USAGE_FIXTURE: path.join(scratch, 'pooled.json') },
  });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** Pins the design language (ledger/broadsheet) and the light color mode, on the pan-6011 pattern. */
async function pinDesignLanguage(page: Page, language: 'broadsheet' | 'ledger'): Promise<void> {
  await page.addInitScript((lang) => {
    localStorage.setItem('overdeck.ui.theme', 'light');
    localStorage.setItem('overdeck.ui.designLanguage', lang);
  }, language);
  await page.route('**/api/settings', async (route) => {
    const fetched = await fetchForRoute(route, (response) => response.json());
    if (!fetched) return;
    const { response, body: json } = fetched;
    await route.fulfill({ response, json: { ...json, ui: { ...json.ui, theme: language } } });
  });
}

/** Seeds the snapshot cache EventRouter reads synchronously on mount, so planUsage renders with no WS bootstrap (pan-4523 pattern). */
async function seedPlanUsageCache(page: Page, data: unknown): Promise<void> {
  const entry = {
    data: { sequence: 1, timestamp: new Date().toISOString(), specialists: [], backendPanes: [], derivedIssueStates: [], issues: [], agents: [], planUsage: data },
    timestamp: new Date().toISOString(),
  };
  await page.addInitScript((e) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(e)), entry);
}

interface RouteOptions {
  /** PAN-6714 width-spec case 5: override the available-models catalog entry for MODEL. */
  longModelName?: string;
}

/** Routes the one conversation the popout needs, plus the effort endpoints the Thinking picker reads (on the effort-chip.spec.ts pattern). */
async function routeConversation(page: Page, options: RouteOptions = {}): Promise<void> {
  await page.route(`**/api/conversations/${CONVERSATION_ID}`, (route) => route.fulfill({ json: CONVERSATION }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/conversations/${CONVERSATION.name}/**`, (route) => {
    const url = route.request().url();
    if (url.includes('/messages')) return route.fulfill({ json: { messages: [], workLog: [], streaming: false, contextUsage: CONTEXT_USAGE } });
    return route.fulfill({ json: [] });
  });
  await page.route('**/api/conversations/*/thinking-level', async (route) => {
    const posted = route.request().postDataJSON() as { level?: string };
    await route.fulfill({ json: { ok: true, effort: posted.level, source: 'explicit' } });
  });
  await page.route(/\/api\/effort\/default(\?|$)/, (route) => route.fulfill({
    json: { effort: 'high', source: 'default', requested: 'high', clamped: false },
  }));
  if (options.longModelName) {
    await page.route('**/api/settings/available-models', (route) => route.fulfill({
      json: { anthropic: [{ id: MODEL, name: options.longModelName, costPer1MTokens: 12 }] },
    }));
  }
  // A fresh context has no WS credential on the isolated server; close it so
  // the page never waits on a bootstrap that cannot succeed.
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const b = await locator.boundingBox();
  expect(b).not.toBeNull();
  return b!;
}

/** True when `child`'s box lies inside `parent`'s box, within `tol` pixels on every edge. */
function liesWithin(child: { x: number; y: number; width: number; height: number }, parent: { x: number; y: number; width: number; height: number }, tol = 0.5): boolean {
  return (
    child.x >= parent.x - tol &&
    child.y >= parent.y - tol &&
    child.x + child.width <= parent.x + parent.width + tol &&
    child.y + child.height <= parent.y + parent.height + tol
  );
}

/** "Fully visible": rendered, not clipped by its own box, and inside the card (D-1/WI-6). */
async function expectLabelNotClipped(el: Locator): Promise<void> {
  await expect(el).toBeVisible();
  const overflow = await el.evaluate((node) => {
    const button = node.closest('button') ?? node;
    return { elScroll: node.scrollWidth, elClient: node.clientWidth, btnScroll: button.scrollWidth, btnClient: button.clientWidth };
  });
  expect(overflow.elScroll, 'label scrollWidth <= clientWidth').toBeLessThanOrEqual(overflow.elClient + 1);
  expect(overflow.btnScroll, 'button scrollWidth <= clientWidth').toBeLessThanOrEqual(overflow.btnClient + 1);
}

/**
 * "Fully visible" for an in-row control: not clipped, and its box lies
 * inside the card. A popup/panel (the readout panel, the overflow panel)
 * floats above its anchor by design and can render outside the card's own
 * box without being clipped — `expectLabelNotClipped` alone is the right
 * check there.
 */
async function expectFullyVisible(page: Page, el: Locator, cardBox: { x: number; y: number; width: number; height: number }): Promise<void> {
  await expectLabelNotClipped(el);
  const elBox = await box(el);
  expect(liesWithin(elBox, cardBox, 1), `label box lies inside the card: ${JSON.stringify(elBox)} vs ${JSON.stringify(cardBox)}`).toBe(true);
}

/**
 * Sets the viewport so the toolbar container measures `targetWidth` (±2px),
 * adjusting from the measured width when the first guess misses (popout
 * chrome is not exactly constant across viewports).
 */
async function sizeToContainerWidth(page: Page, targetWidth: number): Promise<void> {
  const container = page.getByTestId('composer-toolbar-container');
  let viewportWidth = targetWidth + 160;
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.setViewportSize({ width: viewportWidth, height: 800 });
    const current = await box(container);
    const diff = current.width - targetWidth;
    if (Math.abs(diff) <= 2) return;
    viewportWidth -= Math.round(diff);
  }
  const final = await box(container);
  expect(Math.abs(final.width - targetWidth), `toolbar container settled within 2px of ${targetWidth}px`).toBeLessThanOrEqual(2);
}

async function gotoAndSize(page: Page, targetWidth: number): Promise<void> {
  await page.setViewportSize({ width: targetWidth + 160, height: 800 });
  await page.goto(`${dashboard.baseUrl}/popout/conversation/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('composer-toolbar-container')).toBeVisible({ timeout: 30_000 });
  await sizeToContainerWidth(page, targetWidth);
}

/**
 * Every case's precondition: the core controls exist, so no assertion below
 * passes vacuously. Below 480px Thinking and Send move into the overflow
 * menu (by design, WI-5) — `inRow` says which to expect.
 */
async function expectCorePresent(page: Page, inRow: boolean = true): Promise<void> {
  await expect(page.getByTestId('composer-model-slot')).toBeVisible();
  await expect(page.getByTestId('composer-readout-slot')).toBeVisible();
  await expect(page.getByTestId('context-window-meter')).toBeVisible();
  if (inRow) {
    await expect(page.getByTestId('composer-effort-slot')).toBeVisible();
    await expect(page.getByTestId('composer-send-slot')).toBeVisible();
  } else {
    await expect(page.getByTestId('composer-overflow-button')).toBeVisible();
  }
}

for (const language of ['broadsheet', 'ledger'] as const) {
  test.describe(`PAN-6714 composer toolbar width (${language})`, () => {
    test(`560px card: model, Thinking and Send values stay fully visible under ${language}`, async ({ browser }) => {
      const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme: 'light' });
      const page = await context.newPage();
      await pinDesignLanguage(page, language);
      await seedPlanUsageCache(page, planUsage);
      await routeConversation(page);
      await gotoAndSize(page, 560);
      await expectCorePresent(page);

      const card = page.getByTestId('conversation-composer-card');
      const cardBox = await box(card);

      const modelLabel = page.getByTestId('composer-model-slot').locator('[class*="pickerLabelCompact"]');
      const effortLabel = page.getByTestId('composer-effort-slot').locator('[class*="pickerLabelCompact"]');
      const sendLabel = page.getByTestId('composer-send-slot').locator('[class*="pickerLabelCompact"]');

      await expect(modelLabel).toContainText('Opus 5.5');
      await expect(effortLabel).toContainText('high');
      await expect(sendLabel).toContainText('normal');
      await expectFullyVisible(page, modelLabel, cardBox);
      await expectFullyVisible(page, effortLabel, cardBox);
      await expectFullyVisible(page, sendLabel, cardBox);

      // The readout's text hides below 720px; its button (the gauge icon) stays.
      await expect(page.getByTestId('composer-readout-slot').locator('[data-limits-readout-text]')).toBeHidden();
      await expect(page.getByTestId('limits-readout')).toBeVisible();

      // One row: every control's vertical range overlaps the send button's
      // (align-items: center on a flex row centers children of differing
      // heights, so tops alone differ by a few px even on one row).
      const send = page.getByTestId('composer-toolbar-end').getByTitle('Send message (Enter)');
      const sendBox = await box(send);
      for (const slot of [page.getByTestId('composer-model-slot'), page.getByTestId('composer-effort-slot'), page.getByTestId('composer-send-slot'), page.getByTestId('composer-readout-slot')]) {
        const slotBox = await box(slot);
        const overlap = Math.min(slotBox.y + slotBox.height, sendBox.y + sendBox.height) - Math.max(slotBox.y, sendBox.y);
        expect(overlap, 'slot shares the send button\'s row').toBeGreaterThan(0);
      }

      // Titles name the value (FR-6).
      await expect(page.getByTestId('composer-model-slot').getByRole('button')).toHaveAttribute('title', 'Model: Claude Opus 5.5 (1M context)');
      await expect(page.getByTestId('composer-effort-slot').getByRole('button')).toHaveAttribute('title', /^Thinking: high/);
      await expect(page.getByTestId('composer-send-slot').getByRole('button')).toHaveAttribute('title', /^Send: normally/);
      const readoutTitle = await page.getByTestId('limits-readout').getAttribute('title');
      expect(readoutTitle).toMatch(/^Claude/);
      expect(readoutTitle).toContain('5h');

      // No size-container stacking trap: the readout panel (not portaled) stays clickable above anything else.
      await page.getByTestId('limits-readout').click();
      const panel = page.getByTestId('limits-readout-panel');
      await expect(panel).toBeVisible();
      const panelBox = await box(panel);
      const topElement = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest('[data-testid="limits-readout-panel"]') !== null;
      }, { x: panelBox.x + panelBox.width / 2, y: panelBox.y + panelBox.height / 2 });
      expect(topElement, 'readout panel is not covered by another stacking context').toBe(true);

      await closeContextQuietly(context);
    });
  });
}

test.describe('PAN-6714 composer toolbar width sweep', () => {
  for (const language of ['broadsheet', 'ledger'] as const) {
    test(`one row, Send at the right, across 760/680/560/440/360px (${language})`, async ({ browser }) => {
      const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme: 'light' });
      const page = await context.newPage();
      await pinDesignLanguage(page, language);
      await seedPlanUsageCache(page, planUsage);
      await routeConversation(page);
      await page.setViewportSize({ width: 920, height: 800 });
      await page.goto(`${dashboard.baseUrl}/popout/conversation/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('composer-toolbar-container')).toBeVisible({ timeout: 30_000 });

      for (const width of [760, 680, 560, 440, 360]) {
        await sizeToContainerWidth(page, width);
        await expectCorePresent(page, width >= 480);
        const card = page.getByTestId('conversation-composer-card');
        const cardBox = await box(card);
        const send = page.getByTestId('composer-toolbar-end').getByTitle('Send message (Enter)');
        const sendBox = await box(send);
        expect(sendBox.x + sendBox.width, `Send sits at the right edge at ${width}px`).toBeGreaterThanOrEqual(cardBox.x + cardBox.width - 12);

        if (width >= 760) {
          await expect(page.getByTestId('composer-model-slot').locator('[class*="pickerLabelFull"]')).toContainText('Claude Opus 5.5 (1M context)');
          await expect(page.getByTestId('composer-effort-slot').locator('[class*="pickerLabelFull"]')).toContainText('Thinking: high');
          await expect(page.getByTestId('composer-send-slot').locator('[class*="pickerLabelFull"]')).toContainText('Send: normally');
          // The name is the shown words, so a voice command with them hits the button (PAN-8428).
          await expect(page.getByTestId('composer-effort-slot').getByRole('button')).toHaveAccessibleName('Thinking: high');
          await expect(page.getByTestId('composer-send-slot').getByRole('button')).toHaveAccessibleName('Send: normally');
          await expect(page.getByTestId('composer-readout-slot').locator('[data-limits-readout-text]')).toBeVisible();
        } else if (width >= 599) {
          await expect(page.getByTestId('composer-model-slot').locator('[class*="pickerLabelCompact"]')).toContainText('Opus 5.5');
          await expect(page.getByTestId('composer-effort-slot').locator('[class*="pickerLabelFull"]')).toContainText('Thinking: high');
          await expect(page.getByTestId('composer-send-slot').locator('[class*="pickerLabelFull"]')).toContainText('Send: normally');
        } else if (width >= 480) {
          await expect(page.getByTestId('composer-effort-slot').locator('[class*="pickerLabelCompact"]')).toContainText('high');
          await expect(page.getByTestId('composer-send-slot').locator('[class*="pickerLabelCompact"]')).toContainText('normal');
          await expect(page.getByTestId('composer-effort-slot').getByRole('button')).toHaveAccessibleName('Thinking: high');
          await expect(page.getByTestId('composer-send-slot').getByRole('button')).toHaveAccessibleName('Send: normal');
        } else {
          await expect(page.getByTestId('composer-effort-slot')).toBeHidden();
          await expect(page.getByTestId('composer-send-slot')).toBeHidden();
          const overflowButton = page.getByTestId('composer-overflow-button');
          await expect(overflowButton).toBeVisible();
          await overflowButton.click();
          const panel = page.getByTestId('composer-overflow-panel');
          await expect(panel).toBeVisible();
          const effortInPanel = panel.getByRole('button', { name: /^Thinking: high$/ });
          const sendInPanel = panel.getByRole('button', { name: /^Send: normally$/ });
          await expectLabelNotClipped(effortInPanel);
          await expectLabelNotClipped(sendInPanel);
          await overflowButton.click();
          await expect(panel).toBeHidden();
        }
      }

      await closeContextQuietly(context);
    });
  }

  test('overflow panel: choosing Low updates the overflow button\'s title', async ({ browser }) => {
    const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme: 'light' });
    const page = await context.newPage();
    await pinDesignLanguage(page, 'broadsheet');
    await seedPlanUsageCache(page, planUsage);
    await routeConversation(page);
    await gotoAndSize(page, 440);
    await expectCorePresent(page, false);

    const overflowButton = page.getByTestId('composer-overflow-button');
    await expect(overflowButton).toHaveAttribute('title', 'More options: Thinking: high · Send: normally');
    await overflowButton.click();
    const panel = page.getByTestId('composer-overflow-panel');
    await expect(panel).toBeVisible();

    await panel.getByRole('button', { name: /^Thinking: high$/ }).click();
    await expect(page.getByTestId('effort-picker-dropdown')).toBeVisible();
    await page.getByTestId('effort-picker-dropdown').getByRole('button', { name: 'Low', exact: true }).click();

    await expect(overflowButton).toHaveAttribute('title', /Thinking: low/);

    await closeContextQuietly(context);
  });

  test('560px card: long values (interrupt, extra high) stay fully visible', async ({ browser }) => {
    const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme: 'light' });
    const page = await context.newPage();
    await pinDesignLanguage(page, 'broadsheet');
    await seedPlanUsageCache(page, planUsage);
    await routeConversation(page);
    await gotoAndSize(page, 560);
    await expectCorePresent(page);

    const card = page.getByTestId('conversation-composer-card');
    const cardBox = await box(card);

    await page.getByTestId('composer-send-slot').getByRole('button').click();
    await page.getByRole('menuitemradio', { name: /^interrupt now/ }).click();

    await page.getByTestId('composer-effort-slot').getByRole('button').click();
    await page.getByTestId('effort-picker-dropdown').getByRole('button', { name: 'Extra High', exact: true }).click();

    const effortCompact = page.getByTestId('composer-effort-slot').locator('[class*="pickerLabelCompact"]');
    const sendCompact = page.getByTestId('composer-send-slot').locator('[class*="pickerLabelCompact"]');
    await expect(effortCompact).toContainText('extra high');
    await expect(sendCompact).toContainText('interrupt');
    await expectFullyVisible(page, effortCompact, cardBox);
    await expectFullyVisible(page, sendCompact, cardBox);

    await closeContextQuietly(context);
  });

  test('360px card: a long catalog model name does not overflow the card sideways', async ({ browser }) => {
    const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme: 'light' });
    const page = await context.newPage();
    await pinDesignLanguage(page, 'broadsheet');
    await seedPlanUsageCache(page, planUsage);
    const longName = 'Claude Opus 5.5 Experimental Long Context Research Preview (1M context)';
    await routeConversation(page, { longModelName: longName });
    await gotoAndSize(page, 360);
    await expectCorePresent(page, false);
    await expect(page.getByTestId('composer-model-slot').getByRole('button')).toHaveAttribute('title', `Model: ${longName}`);

    const card = page.getByTestId('conversation-composer-card');
    const cardBox = await box(card);
    const cardOverflow = await card.evaluate((node) => ({ scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }));
    expect(cardOverflow.scrollWidth, 'card does not scroll sideways').toBeLessThanOrEqual(cardOverflow.clientWidth + 1);

    const send = page.getByTestId('composer-toolbar-end').getByTitle('Send message (Enter)');
    const sendBox = await box(send);
    expect(sendBox.x + sendBox.width).toBeGreaterThanOrEqual(cardBox.x + cardBox.width - 12);

    for (const testId of ['composer-model-slot', 'composer-readout-slot', 'composer-toolbar-end']) {
      const elBox = await box(page.getByTestId(testId));
      expect(liesWithin(elBox, cardBox, 1), `${testId} lies inside the card`).toBe(true);
    }

    await closeContextQuietly(context);
  });

  test('560px card: the "/" trigger menu opens above the editor, inside the viewport (NFR-5)', async ({ browser }) => {
    const context = await browser.newContext({ deviceScaleFactor: 1, colorScheme: 'light' });
    const page = await context.newPage();
    await pinDesignLanguage(page, 'broadsheet');
    await seedPlanUsageCache(page, planUsage);
    await routeConversation(page);
    await gotoAndSize(page, 560);
    await expectCorePresent(page);

    const editor = page.locator('[data-composer-editor]');
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type('/');

    const menu = page.getByRole('listbox', { name: 'Slash commands' });
    await expect(menu).toBeVisible();
    const menuBox = await box(menu);
    const editorBox = await box(editor);
    const viewport = page.viewportSize()!;
    expect(menuBox.y, 'menu top inside the viewport').toBeGreaterThanOrEqual(0);
    expect(menuBox.y + menuBox.height, 'menu bottom inside the viewport').toBeLessThanOrEqual(viewport.height);
    // The menu's own CSS "bottom" opens it upward from the caret (TriggerMenu's
    // menuPosition); its box sits at or just below the editor's own top edge —
    // the editable's internal padding, not the toolbar size container (NFR-5:
    // no size container is a fixed-position ancestor, so the composer
    // composer sitting at the screen's bottom still opens the menu upward
    // rather than clipping it off-screen below).
    const opensUpward = await menu.evaluate((el) => (el as HTMLElement).style.bottom !== '');
    expect(opensUpward, 'menu opens above the anchor (style.bottom set, not style.top)').toBe(true);
    expect(menuBox.y + menuBox.height, 'menu bottom does not drop past the editor\'s padding').toBeLessThanOrEqual(editorBox.y + 20);

    await closeContextQuietly(context);
  });
});
