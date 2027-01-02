/**
 * PAN-8430: every text can be read, in all eight themes, light and dark. Measured on every desktop
 * page; there is no list of allowed faults. See docs/ACCESSIBILITY.md. `npm run build` first.
 */
import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { runAxe } from './fixtures/axe.js';
import { onEveryDesktopPage } from './fixtures/desktop-pages.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { faintEdges, installPainter, lowContrast } from './fixtures/paint.js';
import { setLook, startLookDashboard, THEME_PAGES, withLookPage } from './fixtures/theme-pages.js';

const LOOKS = DESIGN_LANGUAGE_IDS.flatMap((theme) => (['light', 'dark'] as const).map((mode) => ({ theme, mode })));
/** Previews that show another theme on purpose, and a canvas. */
const SKIP = ['[data-testid^="theme-specimen-"]', '.excalidraw'];
/** What reacts to the pointer: controls, rows, and what Tailwind gives a hover style. */
const UNDER_POINTER = [
  'a', 'button', 'input', 'select', 'textarea', 'summary', 'li', 'tr', '.group', '[class*="group/"]', '[class*="hover:"]', '[class*="row" i]',
  ...['button', 'link', 'tab', 'option', 'menuitem', 'treeitem', 'row', 'switch'].map((role) => `[role="${role}"]`),
].join(',');

/** Hint texts of empty fields below 4.5 to 1. */
async function faintHints(page: Page): Promise<string[]> {
  return page.evaluate((skip) => {
    const { over, layers, ratio } = window.__paint;
    return [...document.querySelectorAll<HTMLInputElement>(':is(input, textarea):placeholder-shown:not(:disabled)')].flatMap((field) => {
      if (!field.placeholder.trim() || field.closest(skip) || !field.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return [];
      const hint = getComputedStyle(field, '::placeholder');
      const behind = layers(field);
      const [back, solid] = [over(behind), over([...behind, hint.color])];
      const front = solid.map((channel, i) => back[i]! + (channel - back[i]!) * Number(hint.opacity));
      const value = ratio(back, front);
      return value < 4.5 ? [`${value.toFixed(2)}: hint "${field.placeholder}" <${field.tagName.toLowerCase()} class="${field.className}">`] : [];
    });
  }, SKIP.join(','));
}

/** Every text and hint of `page` that is too faint in the look it has now. axe adds faded text and text on a picture. */
async function faintTexts(page: Page): Promise<string[]> {
  const axe = await runAxe(page, { rules: ['color-contrast'], exclude: ['.excalidraw'] });
  return [...await lowContrast(page, 'body', SKIP), ...await faintHints(page), ...axe.flatMap(({ nodes }) => nodes.map(({ target, html }) => `axe: ${target} ${html}`))];
}

/** Puts the pointer, as far as CSS can tell, on everything that reacts to it. */
async function hoverAll(page: Page): Promise<void> {
  const session = await page.context().newCDPSession(page);
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  const { root } = await session.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: UNDER_POINTER });
  await Promise.all(nodeIds.map((nodeId) => session.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] })));
}

type Look = (typeof LOOKS)[number];
interface Problems { texts: string[]; edges: string[] }

/** What is wrong on `page` in each of `looks`, as `page, theme mode: ratio, element`. */
async function problemsOf(id: string, page: Page, looks: readonly Look[] = LOOKS): Promise<Problems> {
  const found: Problems = { texts: [], edges: [] };
  const inEachLook = async (kind: keyof Problems, when: string, read: () => Promise<string[]>) => {
    for (const { theme, mode } of looks) {
      await setLook(page, theme, mode === 'dark');
      found[kind].push(...(await read()).map((problem) => `${id}, ${theme} ${mode}${when}: ${problem}`));
    }
  };
  await installPainter(page);
  await inEachLook('texts', '', () => faintTexts(page));
  await inEachLook('edges', '', () => faintEdges(page, SKIP));
  await hoverAll(page);
  await inEachLook('texts', ', under the pointer', () => lowContrast(page, 'body', SKIP));
  return found;
}

let dashboard: IsolatedDashboard;
test.beforeAll(async () => { dashboard = await startLookDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

let measured: Promise<Problems> | undefined;
/** Opens every desktop page once; the tests below share the result. */
function measure(browser: Browser): Promise<Problems> {
  measured ??= (async () => {
    const all: Problems = { texts: [], edges: [] };
    await onEveryDesktopPage((desktopPage) => withLookPage(browser, dashboard.baseUrl, desktopPage, 'light', async (page) => {
      const { texts, edges } = await problemsOf(desktopPage.id, page);
      all.texts.push(...texts);
      all.edges.push(...edges);
    }));
    return all;
  })();
  return measured;
}

test('every text reaches 4.5 to 1, also under the pointer', async ({ browser }) => {
  test.setTimeout(300_000);
  expect((await measure(browser)).texts.join('\n')).toBe('');
});

test('every field has an edge of 3 to 1', async ({ browser }) => {
  test.setTimeout(300_000);
  expect((await measure(browser)).edges.join('\n')).toBe('');
});

test('the time under a message, the separator beside it and the model of a session are drawn in the muted color', async ({ browser }) => {
  for (const [id, selectors] of [['conversation', ['[class*="messageTimestamp"]', '[class*="messageSeparator"]']], ['issue-tab', ['[class*="sessionModel"]']]] as const) {
    await withLookPage(browser, dashboard.baseUrl, THEME_PAGES.find((page) => page.id === id)!, 'light', async (page) => {
      await installPainter(page);
      for (const { theme, mode } of LOOKS) {
        await setLook(page, theme, mode === 'dark');
        for (const selector of selectors) {
          const read = await page.locator(selector).evaluateAll((elements) => elements.map((el) => {
            const { over, layers, ratio } = window.__paint;
            const text = over([...layers(el), getComputedStyle(el).color]);
            return { muted: ratio(text, over([getComputedStyle(el).getPropertyValue('--muted-foreground')])) === 1, ratio: ratio(text, over(layers(el))) };
          }));
          expect(read.length, `${selector} on ${id}`).toBeGreaterThan(0);
          for (const { muted, ratio } of read) {
            expect(muted, `${selector}, ${theme} ${mode}: the muted color`).toBe(true);
            expect(ratio, `${selector}, ${theme} ${mode}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    });
  }
});

test('a faint text, a faint hint and a text that gets faint under the pointer are reported', async ({ page }) => {
  await page.setContent(`<html lang="en"><title>x</title><style>
    .hint::placeholder { color: #aaa; opacity: 1 } .turns:hover { color: #aaa }
  </style><main><p class="faint" style="color: #aaa">Faint</p><p style="opacity: .4">Faded</p><input class="hint" placeholder="Hint" aria-label="x"><button class="turns">Turns</button></main></html>`);
  const found = (await problemsOf('probe', page, [{ theme: 'ledger', mode: 'light' }])).texts.join('\n');
  expect(found).toMatch(/probe, ledger light: 2\.\d\d: "Faint" .*class="faint"/);
  expect(found).toMatch(/probe, ledger light: axe: .*Faded/);
  expect(found).toMatch(/probe, ledger light: 2\.\d\d: hint "Hint" <input class="hint">/);
  expect(found).toMatch(/probe, ledger light, under the pointer: 2\.\d\d: "Turns" .*class="turns"/);
  expect(found).not.toMatch(/probe, ledger light: .*Turns/);
});

test('a field without an edge and one with a faint edge are reported, also through its frame', async ({ page }) => {
  await page.setContent(`<html lang="en"><title>x</title><style>input, div { border: 0 solid #ccc } .faint { border-width: 1px } .strong { border: 1px solid #777 }</style>
    <main><input class="none"><input class="faint"><input class="strong"><div class="field-frame strong"><input class="framed"></div>
    <div class="field-frame faint"><input class="badly-framed"></div><input class="off" disabled></main></html>`);
  const { edges } = await problemsOf('probe', page, [{ theme: 'ledger', mode: 'light' }]);
  expect(edges.map((line) => line.replace(/ of .*class="(.*?)".*/, ' $1'))).toEqual([
    'probe, ledger light: 0.00: edge none', 'probe, ledger light: 1.61: edge faint', 'probe, ledger light: 1.61: edge badly-framed',
  ]);
});
