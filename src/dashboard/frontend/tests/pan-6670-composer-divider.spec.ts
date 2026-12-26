/** PAN-6670, PAN-7014. Run npm run build first. The isolated dashboard serves dist. */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startIsolatedDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

const CONVERSATION = {
  id: 6670,
  name: 'conv-composer-divider',
  tmuxSession: 'conv-composer-divider',
  status: 'active',
  cwd: '/repos/overdeck',
  sessionAlive: true,
  harness: 'claude-code',
  model: 'claude-fable-5-2',
};

const FILLER =
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut ' +
  'labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco ' +
  'laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in ' +
  'voluptate velit esse cillum dolore eu fugiat nulla pariatur excepteur sint occaecat cupidatat.';

const BASE_TIME = Date.now() - 60 * 60_000;
const MESSAGES = Array.from({ length: 60 }, (_, index) => ({
  id: `m${index}`,
  role: index % 2 === 0 ? 'user' : 'assistant',
  text: `${FILLER} (${index})`,
  createdAt: new Date(BASE_TIME + index * 60_000).toISOString(),
}));

const EMPTY_CHANGES = {
  conversation: CONVERSATION.name, repoRoot: CONVERSATION.cwd, rootId: null, branch: 'main', scope: 'conversation',
  uncommitted: [], commits: [],
  totals: { files: 0, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: 0 },
};

async function routeConversation(page: Page): Promise<void> {
  await page.route('**/api/conversations/6670', (route) => route.fulfill({ json: CONVERSATION }));
  await page.route('**/api/conversations/pending-input', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversations/conv-composer-divider/**', (route) => {
    const url = route.request().url();
    if (url.includes('/messages')) return route.fulfill({ json: { messages: MESSAGES, workLog: [], streaming: false } });
    if (url.includes('/changes')) return route.fulfill({ json: EMPTY_CHANGES });
    return route.fulfill({ json: [] });
  });
  await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
}

const editorHeight = (page: Page) =>
  page.locator('[data-composer-editor]').evaluate((el) => el.getBoundingClientRect().height);
const distanceFromBottom = (page: Page) =>
  page.getByTestId('messages-timeline-scroll').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('overdeck.ui.composerEditorHeight'));
/** One task: the restored marker, the measured limit and the editor height from the same render (PAN-7014). */
const composerSnapshot = (page: Page) =>
  page.getByTestId('composer-resize-frame').evaluate((frame) => {
    const divider = frame.querySelector('[data-testid="composer-resize-divider"]');
    const editor = frame.querySelector('[data-composer-editor]');
    const rawMax = divider?.getAttribute('aria-valuemax') ?? null;
    return {
      restored: frame.hasAttribute('data-composer-height-restored'),
      max: rawMax === null ? null : Number(rawMax),
      editorHeight: editor ? editor.getBoundingClientRect().height : null,
    };
  });

/** Pointer-drags the divider by dy, retrying once (pan-6600 pattern) since a drag can land
 * before the page has finished its first layout pass. */
async function dragDivider(page: Page, divider: Locator, dy: number): Promise<void> {
  const before = await divider.getAttribute('aria-valuenow');
  for (let attempt = 0; attempt < 2; attempt++) {
    await divider.hover();
    const { x, y } = await divider.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy, { steps: 6 });
    await page.mouse.up();
    try {
      await expect.poll(() => divider.getAttribute('aria-valuenow'), { timeout: 1_000 }).not.toBe(before);
      return;
    } catch {
      if (attempt === 1) throw new Error('Divider did not respond to the drag');
    }
  }
}

test.describe('PAN-6670 composer resize divider', () => {
  test('drag, pin, limit and persistence', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const page = await context.newPage();
    await routeConversation(page);
    await page.goto(`${dashboard.baseUrl}/popout/conversation/6670`, { waitUntil: 'domcontentloaded' });

    const divider = page.getByTestId('composer-resize-divider');
    await expect(divider).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('(59)')).toBeVisible();

    const before = await editorHeight(page);
    await dragDivider(page, divider, -150);

    const afterDrag = await editorHeight(page);
    expect(afterDrag).toBeGreaterThanOrEqual(before + 150 - 2);
    expect(afterDrag).toBeLessThanOrEqual(before + 150 + 2);
    await expect.poll(async () => Math.abs(Number(await divider.getAttribute('aria-valuenow')) - afterDrag)).toBeLessThanOrEqual(1);
    const storedAfterDrag = Number(await stored(page));
    expect(Math.abs(storedAfterDrag - afterDrag)).toBeLessThanOrEqual(1);
    await expect.poll(() => distanceFromBottom(page)).toBeLessThanOrEqual(2);

    await dragDivider(page, divider, -2000);
    const maxed = await editorHeight(page);
    const valueMax = Number(await divider.getAttribute('aria-valuemax'));
    expect(maxed).toBeLessThanOrEqual(valueMax + 1);

    const frameBox = await page.getByTestId('composer-resize-frame').boundingBox();
    const viewHeight = await page
      .getByTestId('composer-resize-frame')
      .evaluate((el) => el.parentElement!.getBoundingClientRect().height);
    expect(frameBox).not.toBeNull();
    expect(frameBox!.height).toBeLessThanOrEqual(0.7 * viewHeight + 2);

    const storedBeforeReload = Number(await stored(page));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('composer-resize-divider')).toBeVisible({ timeout: 30_000 });
    // PAN-7014: aria-valuemax is absent until the frame's first ResizeObserver callback, so wait
    // for the restored marker and take the limit and the height from the same render.
    let afterReload: Awaited<ReturnType<typeof composerSnapshot>> | undefined;
    await expect.poll(async () => {
      afterReload = await composerSnapshot(page);
      return afterReload.restored;
    }).toBe(true);
    expect(afterReload!.max).not.toBeNull();
    expect(afterReload!.editorHeight).not.toBeNull();
    const expectedAfterReload = Math.min(storedBeforeReload, afterReload!.max!);
    expect(Math.abs(afterReload!.editorHeight! - expectedAfterReload)).toBeLessThanOrEqual(2);

    await context.close();
  });

  test('keyboard steps and double-click reset', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const page = await context.newPage();
    await routeConversation(page);
    await page.goto(`${dashboard.baseUrl}/popout/conversation/6670`, { waitUntil: 'domcontentloaded' });

    const divider = page.getByTestId('composer-resize-divider');
    await expect(divider).toBeVisible({ timeout: 30_000 });
    // PAN-7014/PAN-7016: wait for the frame's own restored marker before the first measurement.
    await expect(page.getByTestId('composer-resize-frame')).toHaveAttribute('data-composer-height-restored', '');
    const auto = await editorHeight(page);

    await divider.focus();
    await divider.press('ArrowUp');
    const afterUp = await editorHeight(page);
    expect(Math.abs(afterUp - (auto + 16))).toBeLessThanOrEqual(2);
    expect(Number.isFinite(Number(await stored(page)))).toBe(true);

    await divider.press('ArrowDown');
    const afterDown = await editorHeight(page);
    expect(Math.abs(afterDown - auto)).toBeLessThanOrEqual(2);

    await divider.dblclick();
    expect(await stored(page)).toBeNull();
    const afterReset = await editorHeight(page);
    expect(Math.abs(afterReset - auto)).toBeLessThanOrEqual(2);

    await context.close();
  });

  test('shows no divider and keeps auto-size below 640px', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await routeConversation(page);
    await page.addInitScript(() => localStorage.setItem('overdeck.ui.composerEditorHeight', '400'));
    await page.goto(`${dashboard.baseUrl}/popout/conversation/6670`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('[data-composer-editor]')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('composer-resize-divider')).not.toBeVisible();
    expect(await editorHeight(page)).toBeLessThanOrEqual(201);

    await context.close();
  });
});
