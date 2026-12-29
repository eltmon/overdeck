/**
 * PAN-7942 — the phone screens in every dashboard theme, light and dark.
 *
 * The theme list is the shared catalog (`DESIGN_LANGUAGE_IDS`), so a theme that somebody adds later is
 * measured without a change here, and a catalog entry without a style sheet fails. The page mounts the
 * real `/m` app and the real shell screens (`fixtures/pan-7942-phone-screens.tsx`), which the spec builds
 * with the phone app's config, so no built `dist` and no dashboard is needed.
 *
 * Contrast is measured from computed colors: each text against everything painted behind it, with alpha,
 * element opacity and the worst color of a gradient taken into account, at rest, hovered, pressed and
 * focused. The lowest value of each theme and mode goes to test-results/pan-7942/contrast.json.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { expect, test, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { build, preview, type PreviewServer } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures/pan-7942-phone-screens.tsx');
const REPORT = path.resolve(here, '../test-results/pan-7942');
const MINIMUM = 4.5;
const TARGET = 48;

const SHELL_SCREENS = ['/shell/machines', '/shell/pair', '/shell/sign-in', '/shell/removed', '/shell/settings', '/shell/web-pair', '/shell/statuses'];
const WEB_SCREENS = ['/m', '/m?tab=to-approve', '/m?tab=conversations', '/m/pipeline', '/m/browser', '/m?tab=usage', '/m/pipeline?issue=PAN-90001'];
/** The first thing that shows a screen has its data. */
const READY: Record<string, string> = {
  '/m': 'Which color?',
  '/m?tab=to-approve': 'Please rename the button',
  '/m?tab=conversations': 'Phone visual pass',
  '/m/pipeline': 'PAN-90001',
  '/m/pipeline?issue=PAN-90001': 'No agent',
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
const API: Record<string, unknown> = {
  '/api/conversations': [conversation(1, 'Phone visual pass'), conversation(2, 'A conversation with a title that is much longer than one line of a phone')],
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
    const paint = (chain: Element[], i: number, under: Rgba): Array<[Rgba, Rgba]> => {
      const style = getComputedStyle(chain[i]!);
      const fill = parse(style.backgroundColor);
      const solid = mix(fill, under, fill[3]);
      const stops = style.backgroundImage.includes('gradient(') ? style.backgroundImage.match(/(?:rgba?|color|oklch|oklab|hsla?)\([^()]*\)/g) ?? [] : [];
      const behinds = [solid, ...stops.map((stop) => mix(parse(stop), solid, parse(stop)[3]))];
      const opacity = Number(style.opacity);
      return behinds.flatMap((behind) => {
        const inside: Array<[Rgba, Rgba]> = i === chain.length - 1 ? [[mix(parse(style.color), behind, parse(style.color)[3]), behind]] : paint(chain, i + 1, behind);
        return inside.map(([ink, back]): [Rgba, Rgba] => [mix(ink, under, opacity), mix(back, under, opacity)]);
      });
    };

    const texts: Array<{ chain: Element[]; text: string; control: boolean }> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement!;
      const box = parent.getBoundingClientRect();
      if (!node.data.trim() || parent.closest('script, style, option, .sr-only') || box.width <= 1 || getComputedStyle(parent).visibility === 'hidden') continue;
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
    }

    const [oldTheme, oldDark] = [html.dataset.theme, html.classList.contains('dark')];
    const lows = { controls: [] as Low[], text: [] as Low[], counted: texts.length };
    for (const theme of themes) {
      for (const mode of ['light', 'dark']) {
        html.dataset.theme = theme;
        html.classList.toggle('dark', mode === 'dark');
        const low: Record<'controls' | 'text', Low | null> = { controls: null, text: null };
        for (const { chain, text, control } of texts) {
          for (const [ink, behind] of paint(chain, 0, [1, 1, 1, 1])) {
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

test('at 320 px with 200% text every action fits, is 48 px high and stays above the keyboard', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await newPhone(browser, { viewport: { width: 320, height: 568 } });
  const problems: string[] = [];
  try {
    for (const screen of [...SHELL_SCREENS, ...WEB_SCREENS]) {
      await open(page, screen);
      await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
      if (screen === '/m') await page.getByRole('button', { name: 'Settings', exact: true }).click();
      problems.push(...await page.evaluate(({ target, name }) => {
        const found: string[] = [];
        // The height the visual viewport has over an open keyboard (lib/visualViewport.ts sets it).
        document.documentElement.style.setProperty('--app-height', '300px');
        const sheet = document.querySelector('[role="dialog"]');
        for (const control of (sheet ?? document).querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled, select:enabled, textarea:enabled, summary')) {
          // A radio or a checkbox is pressed through its label.
          const box = (control.matches('[type="radio"], [type="checkbox"]') ? control.closest('label') ?? control : control);
          if (box.getBoundingClientRect().width === 0) continue;
          control.scrollIntoView({ block: 'nearest' });
          const rect = box.getBoundingClientRect();
          const label = `${name} "${(control.getAttribute('aria-label') ?? control.textContent ?? '').trim().slice(0, 40)}"`;
          if (rect.height < target - 0.5 || rect.width < target - 0.5) found.push(`${label} is ${rect.width.toFixed(0)}x${rect.height.toFixed(0)}`);
          if (rect.left < -0.5 || rect.right > innerWidth + 0.5) found.push(`${label} runs from ${rect.left.toFixed(0)} to ${rect.right.toFixed(0)}`);
          const floor = sheet ? innerHeight : 300;
          if (rect.top > floor - target / 2) found.push(`${label} stays under the keyboard at ${rect.top.toFixed(0)}`);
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
