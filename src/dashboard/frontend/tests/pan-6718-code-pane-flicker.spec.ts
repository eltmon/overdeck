// playwright-ci: exclude PAN-6718 D-6: this spec's two ~55s width sweeps push the test-e2e
// job's single Playwright worker lane past its 30-minute budget (run 50426094902 timed out at
// exactly 30:00, 3s after this file's last test passed). Local red/green runs are in the PR body.
/**
 * Two main-checkout code panes split side by side in the Command Deck must not flicker
 * endlessly at any viewport width (PAN-6718).
 *
 * The deck pane (`.pane` in `Stage/stage.module.css`) is `overflow: auto`. Monaco's
 * `automaticLayout` leaves its DOM at the last measured pixel size for a frame, and the
 * editor bar rewraps when a scrollbar takes width, so any overflow inside a code pane
 * toggles the deck pane's scrollbars forever at some widths. The fix clips `CodePane`'s
 * root; this spec sweeps the viewport 1 px at a time, in both directions, with real
 * (non-headless-hidden) scrollbars, and proves the detector is not vacuous by removing
 * the clip and showing it then finds the loop.
 *
 * **Headless Chromium hides scrollbars by default** (`--hide-scrollbars`), which makes a
 * 15 px scrollbar take 0 px and the loop impossible to reproduce. `test.use` below drops
 * that flag so scrollbars take real layout space, exactly like a desktop browser.
 *
 * Runs against an **isolated** dashboard (its own temp `OVERDECK_HOME` and fake `HOME`,
 * never the operator's live dashboard on :3011), seeded with the shared workflow fixture
 * (`scripts/dev/seed-workflow-fixture.ts`): project `workflow-fixture`, whose main
 * checkout has `src/app.ts` (line 1: `export function main(): string {`) and
 * `docs/shared.md`.
 *
 * `npm run build` first: the fixture serves the built frontend from `dist`.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { startIsolatedDashboard, type IsolatedDashboard } from './fixtures/isolated-dashboard.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const DECK = 'workflow-fixture';

test.setTimeout(240_000);
test.use({ viewport: { width: 1700, height: 900 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

let dashboard: IsolatedDashboard;
let tmp: string;

const pageErrors: string[] = [];
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  page.on('pageerror', (error) => pageErrors.push(error.message));
});
test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

test.beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'pan-6718-code-pane-flicker-'));
  const overdeckHome = path.join(tmp, 'overdeck');
  const fakeHome = path.join(tmp, 'home');
  mkdirSync(overdeckHome, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  await execFileAsync(
    'node',
    ['--import', 'tsx', 'scripts/dev/seed-workflow-fixture.ts', '--root', path.join(tmp, 'fixture'), '--home', fakeHome],
    { cwd: REPO_ROOT, env: { ...process.env, OVERDECK_HOME: overdeckHome, HOME: fakeHome } },
  );
  dashboard = await startIsolatedDashboard({ home: overdeckHome, env: { HOME: fakeHome } });
});

test.afterAll(async () => {
  await dashboard?.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** Seed two main-checkout code panes split row-wise, then open the deck. */
async function openTwoCodePanes(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('overdeck.ui.sidebarCollapsed', 'true');
    localStorage.setItem('overdeck.ui.sessionFeedSidebarOpen', 'false');
    localStorage.setItem(
      'pan-panes:workflow-fixture',
      JSON.stringify([
        { paneId: 'home', paneType: 'home', label: 'Home', createdAt: 1, isPermanent: true },
        { paneId: 'c1', paneType: 'code', label: 'app.ts', createdAt: 2, explorerRootId: 'project:workflow-fixture', explorerPath: 'src/app.ts' },
        { paneId: 'c2', paneType: 'code', label: 'shared.md', createdAt: 3, explorerRootId: 'project:workflow-fixture', explorerPath: 'docs/shared.md' },
      ]),
    );
    localStorage.setItem(
      'pan-layout:workflow-fixture',
      JSON.stringify({ kind: 'split', dir: 'row', a: { kind: 'leaf', paneId: 'c1' }, b: { kind: 'leaf', paneId: 'c2' }, ratio: 0.5 }),
    );
    localStorage.setItem('pan-active-pane:workflow-fixture', 'c1');
  });
  await page.goto(`${dashboard.baseUrl}/command-deck/${DECK}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="code-pane"] .monaco-editor')).toHaveCount(2, { timeout: 30_000 });
  const sentences = page.getByTestId('editor-bar-sentence');
  await expect(sentences).toHaveCount(2);
  for (const sentence of await sentences.all()) await expect(sentence).toHaveText(/^This is the main checkout\./);
}

/**
 * One settle check at the current viewport: samples every deck pane holding a code pane,
 * once per animation frame, until 5 consecutive samples agree or 40 frames pass. A sample
 * is `clientWidth x clientHeight / bar offsetHeight / monaco offsetHeight / V and/or H`
 * (V/H = the deck pane has vertical/horizontal scrollable overflow), joined across panes
 * with `|`. Returns the settled sample, or null if it never settles within 40 frames.
 */
async function settledSample(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    function raf(): Promise<number> {
      return new Promise((resolve) => requestAnimationFrame(resolve));
    }
    function sample(): string {
      const panes = [...document.querySelectorAll<HTMLElement>('[data-pane-id]')].filter((p) =>
        p.querySelector('[data-testid="code-pane"]'),
      );
      return panes
        .map((p) => {
          const bar = p.querySelector<HTMLElement>('[data-testid="editor-bar"]');
          const monaco = p.querySelector<HTMLElement>('.monaco-editor');
          const v = p.scrollHeight > p.clientHeight ? 'V' : '';
          const h = p.scrollWidth > p.clientWidth ? 'H' : '';
          return `${p.clientWidth}x${p.clientHeight}/${bar?.offsetHeight ?? ''}/${monaco?.offsetHeight ?? ''}/${v}${h}`;
        })
        .join('|');
    }
    return (async () => {
      const samples: string[] = [];
      for (let i = 0; i < 40; i++) {
        await raf();
        samples.push(sample());
        const lastFive = samples.slice(-5);
        if (lastFive.length === 5 && lastFive.every((s) => s === lastFive[0])) return lastFive[0];
      }
      return null;
    })();
  });
}

/**
 * Sweeps the viewport width from `from` to `to` in 1 px steps, settling at each width, and
 * returns the widths that never settled or settled with deck-pane overflow (V or H). Stops
 * at the first unstable width when `stopAtFirst`.
 */
async function unstableWidths(page: Page, from: number, to: number, stopAtFirst: boolean): Promise<number[]> {
  const step = from <= to ? 1 : -1;
  const unstable: number[] = [];
  for (let width = from; step > 0 ? width <= to : width >= to; width += step) {
    await page.setViewportSize({ width, height: 900 });
    const sample = await settledSample(page);
    if (sample === null || sample.includes('V') || sample.includes('H')) {
      unstable.push(width);
      if (stopAtFirst) break;
    }
  }
  return unstable;
}

/** Centre point of the text `main` on the topmost rendered line of the first code pane. */
async function mainWordCentre(page: Page): Promise<{ x: number; y: number }> {
  return page.evaluate(() => {
    const pane = [...document.querySelectorAll<HTMLElement>('[data-pane-id]')].find((p) =>
      p.querySelector('[data-testid="code-pane"]'),
    );
    const lines = pane ? [...pane.querySelectorAll<HTMLElement>('.view-line')] : [];
    if (lines.length === 0) throw new Error('no .view-line rendered in the first code pane');
    const topLine = lines.reduce((a, b) => (a.getBoundingClientRect().top <= b.getBoundingClientRect().top ? a : b));
    const walker = document.createTreeWalker(topLine, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as unknown as Text;
      const idx = text.data.indexOf('main');
      if (idx < 0) continue;
      const range = document.createRange();
      range.setStart(text, idx);
      range.setEnd(text, idx + 'main'.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    throw new Error('"main" not found on the topmost line');
  });
}

test('stays still at every width while shrinking', async ({ page }) => {
  await openTwoCodePanes(page);
  expect(await unstableWidths(page, 1700, 1100, false)).toEqual([]);
});

test('stays still at every width while growing', async ({ page }) => {
  await openTwoCodePanes(page);
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(page.locator('[data-testid="code-pane"] .monaco-editor')).toHaveCount(2);
  expect(await unstableWidths(page, 1100, 1700, false)).toEqual([]);
});

test('the detector catches the loop when the clip is removed', async ({ page }) => {
  await openTwoCodePanes(page);
  await page.addStyleTag({ content: '[data-testid="code-pane"]{overflow:visible !important}' });
  const unstable = await unstableWidths(page, 1700, 800, true);
  expect(unstable.length).toBe(1);
  // This test provokes the loop on purpose; a benign ResizeObserver-loop warning from the
  // provoked relayouts does not count as a page error here (other tests keep the strict check).
  for (let i = pageErrors.length - 1; i >= 0; i--) {
    if (/ResizeObserver loop/.test(pageErrors[i])) pageErrors.splice(i, 1);
  }
});

test('a line-1 hover stays visible', async ({ page }) => {
  await openTwoCodePanes(page);
  const { x, y } = await mainWordCentre(page);
  const hover = page.locator('.monaco-hover:not(.hidden)');
  // A single instant jump does not reliably start Monaco's hover timer, and the first
  // hover on a fresh page can also wait on the TypeScript worker's quick-info provider
  // (slower under host load); retry the approach move until the widget appears.
  await expect(async () => {
    await page.mouse.move(x - 20, y, { steps: 5 });
    await page.mouse.move(x, y, { steps: 5 });
    await expect(hover).toContainText('main', { timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
  const hoverVisibleAtCentre = await page.evaluate(() => {
    const hover = document.querySelector('.monaco-hover:not(.hidden)');
    if (!hover) return false;
    const rect = hover.getBoundingClientRect();
    const el = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!el && hover.contains(el);
  });
  expect(hoverVisibleAtCentre).toBe(true);
});
