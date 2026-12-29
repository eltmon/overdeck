/**
 * PAN-7942 — the phone screens in every dashboard theme, light and dark.
 *
 * The theme list is the shared catalog (`DESIGN_LANGUAGE_IDS`), so a theme that somebody adds later is
 * measured without a change here, and a catalog entry without a style sheet fails. The page mounts the
 * real `/m` app and the real shell screens (`apps/mobile/src/shell/__tests__/pan-7942-phone-screens.tsx`), which the spec builds
 * with the phone app's config, so no built `dist` and no dashboard is needed.
 *
 * Contrast is measured from computed colors: each text against everything painted behind it, with alpha,
 * element opacity and the worst color of a gradient taken into account, at rest, hovered, pressed and
 * focused. The lowest value of each theme and mode goes to test-results/pan-7942/contrast-*.json.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { expect, test, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
// In apps/mobile, not here: under src/ it would pull the phone app into the import-cycle scan.
const FIXTURE = path.resolve(here, '../../../../apps/mobile/src/shell/__tests__/pan-7942-phone-screens.tsx');
const REPORT = path.resolve(here, '../test-results/pan-7942');
const MINIMUM = 4.5;
const TARGET = 48;

const SHELL_SCREENS = ['/shell/machines', '/shell/pair', '/shell/sign-in', '/shell/launch', '/shell/removed', '/shell/settings', '/shell/web-pair', '/shell/statuses', '/shell/primitives', '/shell/theme-sheet'];
const WEB_SCREENS = ['/m', '/m?tab=to-approve', '/m?tab=conversations', '/m/pipeline', '/m/browser', '/m?tab=usage', '/m/pipeline?issue=PAN-90001', '/m?conversation=conv-2'];
/** The first thing that shows a screen has its data. */
const READY: Record<string, string> = {
  '/m': 'Which color?',
  '/m?tab=to-approve': 'Please rename the button',
  '/m?tab=conversations': 'Phone visual pass',
  '/m/pipeline': 'PAN-90001',
  '/m/pipeline?issue=PAN-90001': 'No agent',
  '/m?conversation=conv-2': 'The last answer',
};
const STATES: Record<string, string[]> = { rest: [], hover: ['hover'], pressed: ['hover', 'active'], focus: ['focus', 'focus-visible'] };

let server: PreviewServer;
let base: string;
let outDir: string;

// One build for all tests: a dev server would send some 650 modules for each of the screens.
test.beforeAll(async () => {
  test.setTimeout(180_000);
  outDir = mkdtempSync(path.join(tmpdir(), 'pan-7942-phone-'));
  const configFile = path.resolve(here, '../../../../apps/mobile/vite.config.ts');
  await build({
    configFile,
    logLevel: 'error',
    build: {
      outDir, emptyOutDir: true, minify: false, sourcemap: false, cssCodeSplit: false, chunkSizeWarningLimit: 100_000,
      rolldownOptions: { input: FIXTURE, output: { entryFileNames: 'phone.js', assetFileNames: 'assets/[name][extname]' } },
    },
  });
  const css = readdirSync(path.join(outDir, 'assets')).filter((file) => file.endsWith('.css'));
  server = await preview({
    configFile,
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'pan-7942-page',
      configurePreviewServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (!/^\/(m|shell)([/?]|$)/.test(req.url ?? '')) return next();
          res.setHeader('content-type', 'text/html');
          res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
            ${css.map((file) => `<link rel="stylesheet" href="/assets/${file}">`).join('')}</head>
            <body><div id="root"></div><script type="module" src="/phone.js"></script></body></html>`);
        });
      },
    }],
  });
  base = server.resolvedUrls!.local[0]!.replace(/\/$/, '');
});

test.afterAll(async () => {
  await server?.close();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const at = '2026-12-29T12:00:00.000Z';
const conversation = (id: number, title: string) => ({
  id, name: `conv-${id}`, title, status: 'active', issueId: null, createdAt: at, lastAttachedAt: null, lastActivityAt: at,
  sessionAlive: true, tmuxSession: `conv-${id}`, cwd: '/home/dev/alpha', endedAt: null, projectKey: 'alpha',
});
const LONG_TITLE = 'A conversation with a title that is much longer than one line of a phone';
const API: Record<string, unknown> = {
  '/api/conversations/conv-2': { ...conversation(2, LONG_TITLE), harness: 'claude-code', model: 'claude-opus-5-6' },
  '/api/conversations/conv-2/messages': {
    messages: Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: i === 11 ? 'The last answer' : `Message ${i} with some words in it`, createdAt: at, completedAt: at,
    })),
    workLog: [], streaming: false,
  },
  '/api/conversations': [conversation(1, 'Phone visual pass'), conversation(2, LONG_TITLE)],
  '/api/conversations/pending-input': [{
    ...conversation(3, 'Pick a color'), harness: 'claude-code', pendingInputKinds: ['askUserQuestion'],
    pendingAskUserQuestion: { toolUseId: 'tu-1', askedAt: at, questions: [{ question: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }] }] },
  }],
  '/api/registered-projects': [{ key: 'alpha', name: 'alpha', path: '/home/dev/alpha' }],
  '/api/agent-requests': { requests: [] },
  '/api/questions': {
    endedIds: [],
    questions: [{
      id: 'q-0000000a', askerKind: 'conversation', askerId: 'conv-1', askerLabel: 'Flywheel', askerEnded: false, issueId: null, title: 'Close the old issue?',
      context: 'All its items shipped.', choices: [{ label: 'Close', effect: 'It leaves the list.' }, { label: 'Keep', effect: 'Nothing changes.' }], recommended: 0,
      careful: false, link: null, allowFreeAnswer: true, askedAt: at, status: 'open', answer: null, lastError: null,
    }],
  },
  '/api/to-approve': {
    decided: [], othersCanWrite: true, noticeSeen: false,
    entries: [{
      id: 'e1', kind: 'message', service: 'slack', status: 'waiting', revision: 1, writerId: 'u1', writerName: 'Robin', placeLabel: '#design', text: 'Please rename the button',
      quoted: null, thread: null, files: 0, repeats: 1, arrivedAt: at, answerFirst: false, answers: null, lastError: null,
      target: {
        issueId: null, conversation: null, projectKey: 'alpha', projects: [], issueTitle: null, issueUrl: null,
        conversationTitle: null, projectName: 'alpha', ended: false, model: null, plan: null,
      },
    }],
  },
};
const SNAPSHOT = {
  sequence: 1, timestamp: at, specialists: [], backendPanes: [], agents: [],
  issues: [{
    id: 'PAN-90001', identifier: 'PAN-90001', title: 'A pipeline issue with a title that does not fit on one line', description: 'What to build.', status: 'In Progress', priority: 2,
    labels: ['phone'], url: 'https://example.com/90001', createdAt: at, updatedAt: at, source: 'github', project: { id: 'alpha', name: 'alpha', color: '' },
  }],
  derivedIssueStates: [{ issueId: 'PAN-90001', state: 'in-review', attention: 'needs-you' }],
};

async function newPhone(browser: { newContext(options: object): Promise<BrowserContext> }, options: object = {}): Promise<{ context: BrowserContext; page: Page; cdp: CDPSession }> {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block', ...options,
  });
  const page = await context.newPage();
  await page.addInitScript((data) => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data, timestamp: new Date().toISOString() }));
    localStorage.setItem('pan-mobile-expanded-projects', JSON.stringify(['alpha']));
    sessionStorage.setItem('overdeck.logoSting.played', '1');
    // Headless Chromium blocks notifications, which would replace the button by a sentence.
    Object.defineProperty(Notification, 'permission', { get: () => 'default' });
  }, SNAPSHOT);
  await page.route('**/api/**', (route) => {
    const body = API[new URL(route.request().url()).pathname];
    return body === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: body });
  });
  await page.routeWebSocket(/\/ws\//, (ws) => ws.close());
  return { context, page, cdp: await context.newCDPSession(page) };
}

async function open(page: Page, url: string): Promise<void> {
  await page.goto(base + url, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.phone-surface').first()).toBeVisible({ timeout: 30_000 });
  if (READY[url]) await expect(page.getByText(READY[url]).first()).toBeVisible({ timeout: 15_000 });
  // A color on its way to another color would be measured as a third one.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  await page.evaluate(() => document.fonts.ready);
}

async function force(cdp: CDPSession, pseudos: string[]): Promise<void> {
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'a, button, input, select, textarea, summary, [role="button"]' });
  await Promise.all(nodeIds.map((nodeId) => cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: pseudos })));
}

interface Low { theme: string; mode: string; ratio: number; text: string; color: string; behind: string }

/** The lowest contrast of a text in an enabled control, and of any other text, for each theme and mode. */
function measure(page: Page): Promise<{ controls: Low[]; text: Low[]; counted: number }> {
  return page.evaluate((themes) => {
    type Rgba = [number, number, number, number];
    const html = document.documentElement;
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const seen = new Map<string, Rgba>();
    const parse = (value: string): Rgba => {
      let color = seen.get(value);
      if (color) return color;
      const numbers = value.match(/[\d.eE+-]+/g)?.map(Number) ?? [];
      if (value.startsWith('rgb')) color = [numbers[0]! / 255, numbers[1]! / 255, numbers[2]! / 255, numbers[3] ?? 1];
      else if (value.startsWith('color(srgb ')) color = [numbers[0]!, numbers[1]!, numbers[2]!, numbers[3] ?? 1];
      else {
        canvas.clearRect(0, 0, 1, 1);
        canvas.fillStyle = value;
        canvas.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
        color = [r! / 255, g! / 255, b! / 255, a! / 255];
      }
      seen.set(value, color);
      return color;
    };
    const mix = (top: Rgba, under: Rgba, alpha: number): Rgba => [0, 1, 2].map((i) => top[i]! * alpha + under[i]! * (1 - alpha)).concat(1) as Rgba;
    const luminance = (c: Rgba) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
      const v = Math.min(1, Math.max(0, c[i]!));
      return sum + weight * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    }, 0);
    const contrast = (a: Rgba, b: Rgba) => {
      const [x, y] = [luminance(a), luminance(b)];
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    const hex = (c: Rgba) => `#${c.slice(0, 3).map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;

    /** The text color and the color behind it, after the paint of `chain[i]` and everything inside it. One result per gradient color. */
    const paint = (chain: Element[], i: number, under: Rgba, pseudo?: string): Array<[Rgba, Rgba]> => {
      const style = getComputedStyle(chain[i]!);
      const inkColor = getComputedStyle(chain[i]!, pseudo).color;
      const fill = parse(style.backgroundColor);
      const solid = mix(fill, under, fill[3]);
      const stops = style.backgroundImage.includes('gradient(') ? style.backgroundImage.match(/(?:rgba?|color|oklch|oklab|hsla?)\([^()]*\)/g) ?? [] : [];
      const behinds = [solid, ...stops.map((stop) => mix(parse(stop), solid, parse(stop)[3]))];
      const opacity = Number(style.opacity);
      return behinds.flatMap((behind) => {
        const inside: Array<[Rgba, Rgba]> = i === chain.length - 1 ? [[mix(parse(inkColor), behind, parse(inkColor)[3]), behind]] : paint(chain, i + 1, behind, pseudo);
        return inside.map(([ink, back]): [Rgba, Rgba] => [mix(ink, under, opacity), mix(back, under, opacity)]);
      });
    };

    const texts: Array<{ chain: Element[]; text: string; control: boolean; pseudo?: string }> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement!;
      const box = parent.getBoundingClientRect();
      // A dot between two facts is decoration.
      if (!node.data.trim() || node.data.trim() === '·' || parent.closest('script, style, option, .sr-only') || box.width <= 1 || getComputedStyle(parent).visibility === 'hidden') continue;
      if (parent.closest(':disabled, [aria-disabled="true"]')) continue;
      const chain: Element[] = [];
      for (let el: Element | null = parent; el; el = el.parentElement) chain.unshift(el);
      texts.push({ chain, text: node.data.trim().slice(0, 40), control: parent.closest('a, button, input, select, summary, label, [role="button"]') !== null });
    }
    for (const field of document.querySelectorAll<HTMLInputElement>('input:enabled, textarea:enabled, select:enabled')) {
      if (field.getBoundingClientRect().width <= 1 || field.type === 'radio' || field.type === 'checkbox') continue;
      const chain: Element[] = [];
      for (let el: Element | null = field; el; el = el.parentElement) chain.unshift(el);
      texts.push({ chain, text: `field ${field.getAttribute('aria-label') ?? field.placeholder ?? ''}`.slice(0, 40), control: true });
      if (field.placeholder) texts.push({ chain, text: `placeholder ${field.placeholder}`.slice(0, 40), control: true, pseudo: '::placeholder' });
    }

    const [oldTheme, oldDark] = [html.dataset.theme, html.classList.contains('dark')];
    const lows = { controls: [] as Low[], text: [] as Low[], counted: texts.length };
    for (const theme of themes) {
      for (const mode of ['light', 'dark']) {
        html.dataset.theme = theme;
        html.classList.toggle('dark', mode === 'dark');
        const low: Record<'controls' | 'text', Low | null> = { controls: null, text: null };
        for (const { chain, text, control, pseudo } of texts) {
          for (const [ink, behind] of paint(chain, 0, [1, 1, 1, 1], pseudo)) {
            const ratio = contrast(ink, behind);
            const key = control ? 'controls' : 'text';
            if (!low[key] || ratio < low[key].ratio) low[key] = { theme, mode, ratio, text, color: hex(ink), behind: hex(behind) };
          }
        }
        if (low.controls) lows.controls.push(low.controls);
        if (low.text) lows.text.push(low.text);
      }
    }
    html.dataset.theme = oldTheme;
    html.classList.toggle('dark', oldDark);
    return lows;
  }, [...DESIGN_LANGUAGE_IDS]);
}

test('every catalog theme has a light and a dark style sheet of its own', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  try {
    await open(page, '/shell/removed');
    const missing = await page.evaluate((themes) => {
      const selectors: string[] = [];
      const collect = (rules: CSSRuleList) => {
        for (const rule of rules) {
          if (rule instanceof CSSStyleRule && rule.style.getPropertyValue('--primary')) selectors.push(...rule.selectorText.split(',').map((s) => s.trim().replaceAll("'", '"')));
          else if ('cssRules' in rule) collect((rule as CSSGroupingRule).cssRules);
        }
      };
      for (const sheet of document.styleSheets) collect(sheet.cssRules);
      return themes.flatMap((theme) => {
        const own = selectors.filter((selector) => selector.includes(`[data-theme="${theme}"]`));
        return [
          ...(own.some((selector) => !selector.includes('.dark')) ? [] : [`${theme} light`]),
          ...(own.some((selector) => selector.includes('.dark')) ? [] : [`${theme} dark`]),
        ];
      });
    }, [...DESIGN_LANGUAGE_IDS]);
    expect(missing).toEqual([]);
  } finally {
    await context.close();
  }
});

for (const [group, screens] of [['shell', SHELL_SCREENS], ['web', WEB_SCREENS]] as const) {
  test(`text is readable in all themes: ${group} screens`, async ({ browser }) => {
    test.setTimeout(180_000);
    const { context, page, cdp } = await newPhone(browser);
    const lowest = new Map<string, Low & { screen: string; state: string }>();
    const failures = new Set<string>();
    try {
      await cdp.send('DOM.enable');
      await cdp.send('CSS.enable');
      for (const screen of screens) {
        await open(page, screen);
        if (screen === '/m') await page.getByRole('button', { name: 'Settings', exact: true }).click();
        for (const [state, pseudos] of Object.entries(STATES)) {
          await force(cdp, pseudos);
          const { controls, text, counted } = await measure(page);
          expect(counted, `${screen} shows text`).toBeGreaterThan(2);
          for (const low of [...controls, ...(state === 'rest' ? text : [])]) {
            const key = `${low.theme} ${low.mode}`;
            if (low.ratio < (lowest.get(key)?.ratio ?? Infinity)) lowest.set(key, { ...low, screen, state });
            if (low.ratio < MINIMUM) failures.add(`${key} ${screen} ${state}: ${low.ratio.toFixed(2)} "${low.text}" ${low.color} on ${low.behind}`);
          }
        }
        await force(cdp, []);
        for (const [theme, mode] of [['broadsheet', 'light'], ['ledger', 'dark'], ['blueprint', 'light']] as const) {
          await page.evaluate(([id, dark]) => {
            document.documentElement.dataset.theme = id;
            document.documentElement.classList.toggle('dark', dark);
          }, [theme, mode === 'dark'] as const);
          await page.screenshot({ path: path.join(REPORT, `${theme}-${mode}${screen.replace(/\W+/g, '-')}.png`) });
        }
      }
    } finally {
      await context.close();
    }
    mkdirSync(REPORT, { recursive: true });
    writeFileSync(path.join(REPORT, `contrast-${group}.json`), JSON.stringify([...lowest.values()], null, 2));
    expect(lowest.size, 'theme and mode pairs measured').toBe(DESIGN_LANGUAGE_IDS.length * 2);
    expect([...failures]).toEqual([]);
  });
}

test('PAN-7975: a theme tile changes the page and an open sheet at once, and no preview follows the page', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  const requests: string[] = [];
  try {
    await open(page, '/shell/theme-sheet');
    const draft = page.getByRole('textbox', { name: 'Draft' });
    await draft.fill('half a sentence');
    page.on('request', (request) => requests.push(request.url()));
    const look = () => page.evaluate(() => {
      const fill = (el: Element) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).fontFamily, getComputedStyle(el).borderRadius].join(' ');
      return {
        page: getComputedStyle(document.documentElement).getPropertyValue('--primary') + getComputedStyle(document.documentElement).getPropertyValue('--background'),
        sheet: getComputedStyle(document.querySelector('[role="dialog"]')!).getPropertyValue('--primary') + getComputedStyle(document.querySelector('[role="dialog"]')!).getPropertyValue('--background'),
        previews: [...document.querySelectorAll('[role="dialog"] [data-theme]')].map((el) => [el.querySelector('.phone-surface')!, el.querySelector('.chrome-control')!, el.querySelector('.selected-row')!, el.querySelector('.bg-phone-action')!].map(fill).join(' | ')),
      };
    });
    for (const dark of [false, true]) {
      await page.evaluate((on) => document.documentElement.classList.toggle('dark', on), dark);
      const looks = [];
      for (const id of DESIGN_LANGUAGE_IDS) {
        // A script press: a finger outside the text field would take the focus away by itself.
        await page.evaluate((theme) => document.querySelector<HTMLElement>(`[data-component="settings-screen"] button:has([data-theme="${theme}"])`)!.click(), id);
        looks.push(await look());
        expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(id);
        await expect(draft).toBeFocused();
        await expect(draft).toHaveValue('half a sentence');
        await page.screenshot({ path: path.join(REPORT, `picker-sheet-${id}-${dark ? 'dark' : 'light'}.png`) });
      }
      for (const { page: root, sheet } of looks) expect(sheet).toBe(root);
      expect(new Set(looks.map((l) => l.page)).size, 'each theme has its own colors').toBe(DESIGN_LANGUAGE_IDS.length);
      expect(new Set(looks[0]!.previews).size, 'each preview shows its own theme').toBe(DESIGN_LANGUAGE_IDS.length);
      for (const { previews } of looks) expect(previews).toEqual(looks[0]!.previews);
    }
    expect(requests.filter((url) => url.includes('/api/'))).toEqual([]);
    await open(page, '/shell/settings');
    await page.screenshot({ path: path.join(REPORT, 'picker-settings.png'), fullPage: true });
  } finally {
    await context.close();
  }
});

test('PAN-7975: the icons of the system bars follow what the page paints below them', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  const surfaces = () => page.evaluate((themes) => {
    const html = document.documentElement;
    const measure = (window as unknown as { barSurface(edge: string): string | null }).barSurface;
    return Object.fromEntries(themes.flatMap((theme) => ['light', 'dark'].map((mode) => {
      html.dataset.theme = theme;
      html.classList.toggle('dark', mode === 'dark');
      return [`${theme} ${mode}`, `${measure('top')} ${measure('bottom')}`];
    })));
  }, [...DESIGN_LANGUAGE_IDS]);
  const expected = (darkHeaders: string[]) => Object.fromEntries(DESIGN_LANGUAGE_IDS.flatMap((theme) => [
    [`${theme} light`, darkHeaders.includes(theme) ? 'dark light' : 'light light'], [`${theme} dark`, 'dark dark'],
  ]));
  const cdp = await context.newCDPSession(page);
  const insets = (top: number, bottom: number) => cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom } });
  try {
    // An older Android WebView keeps the page out of the bars: the page has no say, and the mode decides.
    await open(page, '/shell/machines');
    expect(new Set(Object.values(await surfaces()))).toEqual(new Set(['null null']));
    await insets(47, 34);
    // With a header: three themes have a dark one in light mode.
    await open(page, '/shell/machines');
    expect(await surfaces()).toEqual(expected(['blueprint', 'kelp', 'kiln']));
    await open(page, '/m');
    expect(await surfaces()).toEqual(expected(['blueprint', 'kelp', 'kiln']));
    // Without a header the page itself is below the status bar.
    await open(page, '/shell/removed');
    expect(await surfaces()).toEqual(expected([]));
    // After a turn.
    await open(page, '/shell/machines');
    await page.setViewportSize({ width: 844, height: 390 });
    expect(await surfaces()).toEqual(expected(['blueprint', 'kelp', 'kiln']));

    // The theme of the last launch survives the load of the shared useDesignLanguage module.
    await page.evaluate(() => localStorage.setItem('overdeck.ui.designLanguage', 'kiln'));
    await open(page, '/m');
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('kiln');
  } finally {
    await context.close();
  }
});

test('at 320 px with 200% text every action fits, is 48 px high and stays above the keyboard', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPhone(browser, { viewport: { width: 320, height: 568 } });
  const problems: string[] = [];
  try {
    for (const screen of [...SHELL_SCREENS, ...WEB_SCREENS]) {
      await open(page, screen);
      await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      if (screen === '/m') await page.getByRole('button', { name: 'Settings', exact: true }).click();
      // The height the visual viewport has over an open keyboard (lib/visualViewport.ts sets it).
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--app-height', '300px');
        return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      problems.push(...await page.evaluate(({ target, name }) => {
        const found: string[] = [];
        const sheet = document.querySelector('[role="dialog"]');
        const controls = [...(sheet ?? document).querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled, select:enabled, textarea:enabled, summary')];
        // Two controls of the same scroller never lie on each other.
        const area = (el: Element) => el.closest('[class*="overflow-y-auto"], nav, header');
        controls.filter((el) => el.getBoundingClientRect().width > 1).forEach((a, i, all) => all.slice(i + 1).forEach((b) => {
          const [x, y] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
          const [w, h] = [Math.min(x.right, y.right) - Math.max(x.left, y.left), Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top)];
          if (w > 1 && h > 1 && area(a) === area(b) && !a.contains(b) && !b.contains(a)) found.push(`${name} "${a.ariaLabel ?? a.textContent}" lies on "${b.ariaLabel ?? b.textContent}" by ${w.toFixed(0)}x${h.toFixed(0)}`);
        }));
        for (const control of controls) {
          // A radio or a checkbox is pressed through its label.
          const box = (control.matches('[type="radio"], [type="checkbox"]') ? control.closest('label') ?? control : control);
          if (box.getBoundingClientRect().width === 0) continue;
          control.scrollIntoView({ block: 'nearest' });
          const rect = box.getBoundingClientRect();
          const label = `${name} "${(control.getAttribute('aria-label') ?? control.textContent ?? '').trim().slice(0, 40)}"`;
          if (rect.height < target - 0.5 || rect.width < target - 0.5) found.push(`${label} is ${rect.width.toFixed(0)}x${rect.height.toFixed(0)}`);
          if (rect.left < -0.5 || rect.right > innerWidth + 0.5) found.push(`${label} runs from ${rect.left.toFixed(0)} to ${rect.right.toFixed(0)}`);
          if (rect.top > 300 - target / 2) found.push(`${label} stays under the keyboard at ${rect.top.toFixed(0)}`);
          if (control.tagName === 'BUTTON' && (control.scrollWidth > control.clientWidth + 1 || control.scrollHeight > control.clientHeight + 1)) found.push(`${label} does not hold its text`);
        }
        return found;
      }, { target: TARGET, name: screen }));
      await page.screenshot({ path: path.join(REPORT, `large-text${screen.replace(/\W+/g, '-')}.png`) });
    }
  } finally {
    await context.close();
  }
  expect(problems).toEqual([]);
});

for (const [size, viewport, visible] of [
  ['320 px, 200% text, keyboard open', { width: 320, height: 568 }, 300],
  ['320 px, 200% text', { width: 320, height: 568 }, 568],
  ['390 px, 100% text, keyboard open', { width: 390, height: 844 }, 480],
] as const) {
  test(`a conversation keeps its header, the text field and Send in view: ${size}`, async ({ browser }) => {
    const { context, page } = await newPhone(browser, { viewport });
    try {
      await open(page, '/m?conversation=conv-2');
      if (size.includes('200%')) await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      const editor = page.locator('[data-composer-editor] [contenteditable="true"]');
      await editor.click();
      // The keyboard comes after the focus.
      await page.evaluate((height) => document.documentElement.style.setProperty('--app-height', `${height}px`), visible);
      const inView = async (name: string, locator: ReturnType<Page['locator']>) => {
        // Nothing is scrolled here: a person cannot scroll a cut-off part either.
        await expect.poll(async () => {
          const box = await locator.boundingBox();
          return box && box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= visible;
        }, { message: `${name} is in view` }).toBe(true);
      };
      const all = async () => {
        await inView('Browser', page.getByRole('button', { name: 'Browser', exact: true }));
        await inView('Back', page.getByRole('button', { name: 'Back', exact: true }));
        await inView('the text field', page.locator('[data-composer-editor]'));
        await inView('Attach', page.getByRole('button', { name: /^Attach/ }));
        await inView('Send', page.getByRole('button', { name: /^Send message/ }));
      };
      await all();
      for (let line = 0; line < 12; line += 1) {
        await page.keyboard.type(`Line ${line} of a long draft`);
        await page.keyboard.press('Shift+Enter');
      }
      await all();
      expect(await page.evaluate(() => document.querySelector('main')!.scrollWidth), 'the page does not pan sideways').toBe(viewport.width);
      await page.screenshot({ path: path.join(REPORT, `conversation-${viewport.width}-${visible}.png`) });

      // The panel's own header is a scroll away at most, and leaving the field does not take it away again.
      const rename = page.getByRole('button', { name: /^Rename/ });
      await editor.blur();
      await page.locator('.phone-conversation-panel').evaluate((panel) => { panel.scrollTop = 0; });
      await inView('Rename', rename);
      await rename.click();
      const title = page.getByRole('textbox', { name: /^Rename/ });
      await expect(title).toBeFocused();
      await inView('the new title', title);
    } finally {
      await context.close();
    }
  });
}

test('the header and the tab bar leave the safe areas free, and the theme font is loaded', async ({ browser }) => {
  const { context, page, cdp } = await newPhone(browser);
  try {
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
    await open(page, '/m');
    await expect(page.locator('header').first()).toHaveCSS('padding-top', '47px');
    await expect(page.getByRole('navigation', { name: 'Phone sections' })).toHaveCSS('padding-bottom', '34px');
    const fonts = await page.evaluate(async (themes) => {
      const surface = document.querySelector('.phone-surface')!;
      const result: string[] = [];
      for (const theme of themes) {
        document.documentElement.dataset.theme = theme;
        const { fontFamily } = getComputedStyle(surface);
        const loaded = await document.fonts.load(`16px ${fontFamily}`);
        if (loaded.length === 0) result.push(`${theme}: ${fontFamily}`);
      }
      return result;
    }, [...DESIGN_LANGUAGE_IDS]);
    expect(fonts, 'themes whose font did not load').toEqual([]);
  } finally {
    await context.close();
  }
});

test('a status has the same meaning by color in every theme: blue, amber, red, green', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  try {
    await open(page, '/shell/statuses');
    const wrong = await page.evaluate((themes) => {
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const hue = (value: string) => {
        canvas.fillStyle = value;
        canvas.fillRect(0, 0, 1, 1);
        const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data as unknown as [number, number, number];
        const [max, spread] = [Math.max(r, g, b), Math.max(r, g, b) - Math.min(r, g, b)];
        return ((max === r ? (g - b) / spread : max === g ? 2 + (b - r) / spread : 4 + (r - g) / spread) * 60 + 360) % 360;
      };
      const ranges = { running: [195, 260], waiting: [20, 55], failed: [340, 375], completed: [80, 175] };
      const found: string[] = [];
      for (const theme of themes) {
        for (const dark of [false, true]) {
          document.documentElement.dataset.theme = theme;
          document.documentElement.classList.toggle('dark', dark);
          for (const [status, [from, to]] of Object.entries(ranges)) {
            const at = hue(getComputedStyle(document.querySelector(`[data-status="${status}"] > .phone-dot`)!).backgroundColor);
            if (!((at >= from! && at <= to!) || at + 360 <= to!)) found.push(`${theme} ${dark ? 'dark' : 'light'} ${status}: hue ${at.toFixed(0)}`);
          }
        }
      }
      return found;
    }, [...DESIGN_LANGUAGE_IDS]);
    expect(wrong).toEqual([]);
  } finally {
    await context.close();
  }
});

test('the keyboard focus is visible on every control of the shell settings', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  try {
    await open(page, '/shell/settings');
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      const ring = await page.evaluate(() => {
        const control = document.activeElement!;
        const shown = control.matches('[type="radio"]') ? control.closest('label')! : control;
        const style = getComputedStyle(shown);
        return { name: control.textContent || control.getAttribute('value'), visible: (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2) || style.boxShadow !== 'none' };
      });
      expect(ring.visible, `focus ring on ${ring.name}`).toBe(true);
    }
  } finally {
    await context.close();
  }
});

test('at 320 px with 200% text a long title takes more lines and its details stand below it', async ({ browser }) => {
  const { context, page } = await newPhone(browser, { viewport: { width: 320, height: 568 } });
  try {
    for (const [screen, title, details] of [
      ['/shell/primitives', 'A row with a title that is much longer than one line of a phone', 'details of the row'],
      ['/shell/machines', 'studio-workstation-with-a-long-name', '0000-1111-2222-3333-4444'],
      ['/m/pipeline', 'A pipeline issue with a title that does not fit on one line', null],
      ['/m?tab=conversations', 'A conversation with a title that is much longer than one line of a phone', null],
    ] as const) {
      await open(page, screen);
      await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      const box = await page.getByText(title).first().evaluate((el, details) => {
        const rect = el.getBoundingClientRect();
        // What stands below the title in its own row: the named details, or the next element.
        const below = details === null
          ? el.nextElementSibling ?? el.parentElement!.nextElementSibling
          : [...el.closest('button')!.querySelectorAll('span')].find((span) => span.textContent === details)!;
        return {
          cut: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
          lines: rect.height / parseFloat(getComputedStyle(el).lineHeight), right: rect.right, gap: below ? below.getBoundingClientRect().top - rect.bottom : null,
        };
      }, details);
      expect(box.cut, `${screen}: the title is cut`).toBe(false);
      expect(box.lines, `${screen}: lines of the title`).toBeGreaterThan(1.9);
      expect(box.right, screen).toBeLessThanOrEqual(320);
      expect(box.gap ?? 0, `${screen}: the details overlap the title`).toBeGreaterThanOrEqual(-1);
      await page.getByText(title).first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(REPORT, `long-title${screen.replace(/\W+/g, '-')}.png`) });
    }
  } finally {
    await context.close();
  }
});

test('Back closes a sheet once, stays on the page and focuses the opener', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  try {
    await open(page, '/m');
    await page.getByRole('navigation', { name: 'Phone sections' }).getByText('Pipeline').click();
    await expect(page).toHaveURL(/pipeline/);
    const url = page.url();
    const opener = page.getByRole('button', { name: 'Settings', exact: true });
    const sheet = page.getByRole('dialog', { name: 'Settings' });

    await opener.click();
    await expect(sheet).toBeVisible();
    await page.evaluate(() => new Promise((done) => setTimeout(done, 0)));
    await page.evaluate(() => history.back());
    await expect(sheet).toBeHidden();
    await expect(opener).toBeFocused();
    expect(page.url()).toBe(url);

    // Closed with its button: no entry is left, so the next Back leaves the page.
    await opener.click();
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(sheet).toBeHidden();
    await expect.poll(() => page.evaluate(() => (history.state as { phoneSheet?: number } | null)?.phoneSheet ?? null)).toBeNull();
    await page.evaluate(() => history.back());
    await expect(page).not.toHaveURL(url);
  } finally {
    await context.close();
  }
});

test('a sheet that ends by going to another page costs no extra Back', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  try {
    await open(page, '/m/pipeline');
    await page.getByRole('navigation', { name: 'Phone sections' }).getByText('Conversations').click();
    await expect(page).toHaveURL(/tab=conversations/);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (history.state as { phoneSheet?: number } | null)?.phoneSheet ?? null)).not.toBeNull();
    // As Float and Close tab do it: the sheet closes and the app goes to a page in one step.
    await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).evaluate((close: HTMLElement) => {
      close.click();
      history.pushState({}, '', '/m/browser');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.getByRole('dialog')).toBeHidden();
    await page.evaluate(() => history.back());
    await expect(page).toHaveURL(/tab=conversations/);
    await expect.poll(() => page.evaluate(() => (history.state as { phoneSheet?: number } | null)?.phoneSheet ?? null)).toBeNull();
    await page.evaluate(() => history.back());
    await expect(page).toHaveURL(/pipeline/);
  } finally {
    await context.close();
  }
});

test('a theme change repaints header, row, sheet, states and field, and keeps the draft', async ({ browser }) => {
  const { context, page } = await newPhone(browser);
  try {
    await open(page, '/shell/primitives');
    await page.getByLabel('Name').fill('a draft');
    const changes = await page.evaluate(() => {
      const byText = (text: string) => [...document.querySelectorAll('.phone-surface *')].find((el) => el.childElementCount === 0 && el.textContent === text)!;
      const parts: Record<string, Element> = {
        header: document.querySelector('header')!, row: document.querySelector('.phone-row span span')!, sheet: document.querySelector('[role="dialog"]')!,
        empty: byText('Nothing here.'), retry: byText('Load the rows again'), field: document.querySelector('input')!,
      };
      const look = () => Object.fromEntries(Object.entries(parts).map(([name, el]) => {
        const style = getComputedStyle(el);
        return [name, { colors: `${style.color} ${style.backgroundColor} ${style.borderTopColor}`, font: style.fontFamily, corners: `${style.borderTopLeftRadius} ${style.borderTopRightRadius}` }];
      }));
      const html = document.documentElement;
      html.dataset.theme = 'broadsheet';
      html.classList.remove('dark');
      const before = look();
      html.dataset.theme = 'ledger';
      html.classList.add('dark');
      const after = look();
      return Object.keys(parts).map((name) => ({
        name, same: parts[name]!.isConnected, colors: before[name]!.colors !== after[name]!.colors, font: before[name]!.font !== after[name]!.font, corners: before[name]!.corners !== after[name]!.corners,
      }));
    });
    const round = ['sheet', 'retry', 'field'];
    expect(changes).toEqual(changes.map(({ name }) => ({ name, same: true, colors: true, font: true, corners: round.includes(name) })));
    await expect(page.getByLabel('Name')).toHaveValue('a draft');
    await expect(page.getByLabel('Name')).toBeFocused();
  } finally {
    await context.close();
  }
});
