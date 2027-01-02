/**
 * PAN-8430: every text, the edge of every field and every focus ring can be seen, light and dark.
 * Measured on every desktop page, the main ones in all eight themes; there is no list of allowed
 * faults. See docs/ACCESSIBILITY.md. `npm run build` first.
 */
import { DESIGN_LANGUAGE_IDS, WS_METHODS } from '@overdeck/contracts';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { runAxe } from './fixtures/axe.js';
import { onEveryDesktopPage } from './fixtures/desktop-pages.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { BLENDED, faintEdges, installPainter, lowContrast } from './fixtures/paint.js';
import { setLook, SIMPLE_PAGES, startLookDashboard, stopMotion, THEME_PAGES, withLookPage } from './fixtures/theme-pages.js';

const LOOKS = DESIGN_LANGUAGE_IDS.flatMap((theme) => (['light', 'dark'] as const).map((mode) => ({ theme, mode })));
/** All looks for the main pages; Ledger and Broadsheet for the many tab pages, or the test needs 4 minutes in CI. */
const MAIN_PAGES = new Set([...THEME_PAGES, ...SIMPLE_PAGES].map(({ id }) => id));
const looksOf = (id: string) => (MAIN_PAGES.has(id) ? LOOKS : LOOKS.filter(({ theme }) => theme === 'ledger' || theme === 'broadsheet'));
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

/** Every text and hint of `page` that is too faint in the look it has now. axe measures the blended texts, and only those: it is slow. */
async function faintTexts(page: Page): Promise<string[]> {
  const found = [...await lowContrast(page, 'body', SKIP), ...await faintHints(page)];
  if (await page.locator(BLENDED).count() === 0) return found;
  const axe = await runAxe(page, { rules: ['color-contrast'], include: BLENDED, exclude: ['.excalidraw'] });
  return [...found, ...axe.flatMap(({ nodes }) => nodes.map(({ target, html }) => `axe: ${target} ${html}`))];
}

/** Marks one Tab stop for each tag and class, and presses Tab, so that the browser shows the ring of what a script focuses. */
async function markTabStops(page: Page): Promise<void> {
  await page.keyboard.press('Tab');
  await page.evaluate(({ stops, skip }) => {
    const kinds = new Set<string>();
    for (const el of document.querySelectorAll(stops)) {
      const kind = `${el.tagName} ${el.getAttribute('class') ?? ''}`;
      if (kinds.has(kind) || Number(el.getAttribute('tabindex')) < 0 || el.matches(':disabled') || el.closest(skip) || !el.checkVisibility({ visibilityProperty: true })) continue;
      kinds.add(kind);
      el.setAttribute('data-tab-stop', '');
    }
  }, { stops: 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable="true"]', skip: [...SKIP, '.xterm', '.monaco-editor'].join(',') });
}

/** Marked Tab stops that show the focus with less than 3 to 1. The ring of a field in a frame is the frame's. */
async function weakRings(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-tab-stop]')].flatMap((el) => {
    el.focus({ preventScroll: true });
    if (document.activeElement !== el) return [];
    const frame = el.matches('input, textarea, [contenteditable="true"]') ? el.closest('.field-frame') : null;
    const value = window.__paint.ring(frame ?? el);
    el.blur();
    return value < 3 ? [`${value.toFixed(2)}: focus ring of <${el.tagName.toLowerCase()} class="${el.getAttribute('class') ?? ''}"> "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}"`] : [];
  }));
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
interface Problems { texts: string[]; edges: string[]; rings: string[] }

/** What is wrong on `page` in each of `looks`, as `page, theme mode: ratio, element`. */
async function problemsOf(id: string, page: Page, looks: readonly Look[] = LOOKS): Promise<Problems> {
  const found: Problems = { texts: [], edges: [], rings: [] };
  const inEachLook = async (kind: keyof Problems, when: string, read: () => Promise<string[]>) => {
    for (const { theme, mode } of looks) {
      await setLook(page, theme, mode === 'dark');
      found[kind].push(...(await read()).map((problem) => `${id}, ${theme} ${mode}${when}: ${problem}`));
    }
  };
  await installPainter(page);
  await inEachLook('texts', '', () => faintTexts(page));
  // A dialog gives its first field the focus, and the ring then covers the edge.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await inEachLook('edges', '', () => faintEdges(page, SKIP));
  await markTabStops(page);
  await inEachLook('rings', '', () => weakRings(page));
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
    const all: Problems = { texts: [], edges: [], rings: [] };
    await onEveryDesktopPage((desktopPage) => withLookPage(browser, dashboard.baseUrl, desktopPage, 'light', async (page) => {
      const { texts, edges, rings } = await problemsOf(desktopPage.id, page, looksOf(desktopPage.id));
      all.texts.push(...texts);
      all.edges.push(...edges);
      all.rings.push(...rings);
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

test('everything that takes the focus shows it with 3 to 1', async ({ browser }) => {
  test.setTimeout(300_000);
  expect((await measure(browser)).rings.join('\n')).toBe('');
});

test('a menu row that the keyboard reaches has a focus ring of 3 to 1', async ({ browser }) => {
  await withLookPage(browser, dashboard.baseUrl, THEME_PAGES.find(({ id }) => id === 'work-board')!, 'light', async (page) => {
    await installPainter(page);
    await page.getByTestId('issue-card-PAN-201').getByRole('button', { name: /issue actions$/i }).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    const row = page.locator('[role^="menuitem"]:focus-visible');
    await expect(row).toBeVisible();
    for (const { theme, mode } of LOOKS) {
      await setLook(page, theme, mode === 'dark');
      expect(await row.evaluate((el) => window.__paint.ring(el)), `${theme} ${mode}`).toBeGreaterThanOrEqual(3);
    }
  });
});

/** What a person opens over a page; no page shows it at first. */
const OPENED: ReadonlyArray<{ name: string; field: string; open: (page: Page) => Promise<void> }> = [
  { name: 'the search of a conversation', field: 'input[aria-label="Search conversation"]', open: (page) => page.keyboard.press('Control+f') },
  { name: 'the New conversation dialog', field: '[role="dialog"] select', open: async (page) => {
    await page.getByTestId('left-column').getByTestId('new-conversation-caret').click();
    await page.getByTestId('new-conversation-with-options').click();
  } },
  { name: 'the file editor', field: '[data-testid="editor-pane-textarea"]', open: async (page) => {
    // The page's own socket is closed; the editor needs two answers from it.
    const answers: Record<string, unknown> = {
      [WS_METHODS.resolveFilePathExists]: { exists: true, kind: 'file' },
      [WS_METHODS.readFileAtPath]: { text: 'A note.', lang: 'markdown', mtimeMs: 1, totalLines: 1, writable: true },
    };
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.onMessage((raw) => {
      for (const frame of [JSON.parse(raw.toString()) as { _tag: string; id?: string; tag?: string }].flat()) {
        if (frame._tag === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        const value = answers[frame.tag ?? ''];
        if (value) ws.send(JSON.stringify({ _tag: 'Exit', requestId: String(frame.id), exit: { _tag: 'Success', value } }));
      }
    }));
    await page.route('**/api/conversations/*/messages*', (route) => route.fulfill({ json: {
      messages: [{ id: 'u1', role: 'user', text: 'Hello', createdAt: new Date().toISOString() }, { id: 'a1', role: 'assistant', text: 'See [note.md](/work/note.md).', createdAt: new Date().toISOString() }],
      workLog: [], subagents: [], streaming: false, window: { cursor: null, hasOlder: false, transcript: '1:8430' },
    } }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await stopMotion(page);
    await page.locator('.chat-markdown-file-link').click();
  } },
];
for (const { name, field, open } of OPENED) {
  test(`${name} has readable text, edges and focus rings`, async ({ browser }) => {
    await withLookPage(browser, dashboard.baseUrl, THEME_PAGES.find(({ id }) => id === 'conversation')!, 'light', async (page) => {
      await open(page);
      await expect(page.locator(field).first()).toBeVisible();
      expect(await problemsOf(name, page)).toEqual({ texts: [], edges: [], rings: [] });
    });
  });
}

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

test('a Tab stop without a focus ring and one with a faint ring are reported, also through its frame', async ({ page }) => {
  await page.setContent(`<html lang="en"><title>x</title><style>
    :focus { outline: 0 } .faint:focus-visible { outline: 2px solid #ccc } .inside { background: #00f } .inside:focus-visible { outline: 2px solid #00c; outline-offset: -2px }
    .strong:focus-visible, .field-frame:has(.framed:focus-visible) { outline: 2px solid #777 }</style><main>
    <button class="none">None</button><button class="faint">Faint</button><button class="inside">Inside</button><button class="strong">Strong</button>
    <div class="field-frame"><input class="framed"></div><div class="field-frame"><input class="badly-framed"></div><h1 tabindex="-1" class="heading">x</h1></main></html>`);
  const { rings } = await problemsOf('probe', page, [{ theme: 'ledger', mode: 'light' }]);
  expect(rings.map((line) => line.replace(/ring of .*class="(.*?)".*/, 'ring $1'))).toEqual([
    'probe, ledger light: 0.00: focus ring none', 'probe, ledger light: 1.61: focus ring faint',
    'probe, ledger light: 1.31: focus ring inside', 'probe, ledger light: 0.00: focus ring badly-framed',
  ]);
});
