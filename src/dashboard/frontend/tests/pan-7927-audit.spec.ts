// playwright-ci: exclude local accessibility review, see docs/ACCESSIBILITY.md
/**
 * PAN-7927: measures what axe cannot see, on the seeded pages, on every path of `TAB_PATHS` and on the
 * phone screens: the keyboard, focus rings, states, targets, zoom, motion, forced colors and color vision.
 *
 * It writes one JSON file for each measure and the pictures to test-results/pan-7927/, and judges
 * nothing: a test fails only when a page does not open. `npm run build` first. Playwright empties
 * test-results when a run starts, so copy what you want to keep.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { TAB_PATHS } from '../src/App/routes.js';
import { runAxe } from './fixtures/axe.js';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { installPainter, lowContrast } from './fixtures/paint.js';
import { newPhone, open as openPhone, servePhoneScreens, stopPhoneScreens } from './fixtures/phone-screens.js';
import { fetchForRoute } from './fixtures/route-teardown.js';
import { seedEmptySnapshot } from './fixtures/snapshot-cache.js';
import { setLook, SIMPLE_PAGES, startLookDashboard, THEME_PAGES, withLookPage, type ThemePage } from './fixtures/theme-pages.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../test-results/pan-7927');
const DESKTOP = { width: 1280, height: 900 };
const LOOKS = DESIGN_LANGUAGE_IDS.flatMap((theme) => [{ theme, dark: false }, { theme, dark: true }]);
const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"]), [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], [role="link"]';
type Surface = 'desktop' | 'phone view' | 'phone app';
interface Target { id: string; surface: Surface; seeded: boolean }

test.describe.configure({ mode: 'parallel' });
test.setTimeout(300_000);

/** One file for each page while the tests run side by side; the last one to write puts them together. */
function record(measure: string, target: Target, values: object): void {
  const parts = join(OUT, 'parts', measure);
  mkdirSync(parts, { recursive: true });
  writeFileSync(join(parts, `${target.id.replace(/\W+/g, '-')}.json`), JSON.stringify({ page: target.id, surface: target.surface, seeded: target.seeded, ...values }));
  const all = readdirSync(parts).sort().flatMap((file) => {
    try { return [JSON.parse(readFileSync(join(parts, file), 'utf8')) as object]; } catch { return []; }
  });
  const temporary = join(OUT, `${measure}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(all, null, 1)}\n`);
  renameSync(temporary, join(OUT, `${measure}.json`));
}

/** Helpers inside the page: a short name for an element, and whether it can be seen. */
async function installTools(page: Page): Promise<void> {
  await installPainter(page);
  await page.evaluate((interactive) => {
    const describe = (el: Element | null): string => {
      if (!el || el === document.body || el === document.documentElement) return 'page';
      const words = (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 50);
      const owner = el.closest('[data-testid]')?.getAttribute('data-testid') ?? el.closest('[data-component]')?.getAttribute('data-component') ?? '';
      return `<${el.tagName.toLowerCase()}${el.getAttribute('role') ? ` role=${el.getAttribute('role')}` : ''}> "${words}" in ${owner}`;
    };
    const visible = (el: Element) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    Object.assign(window, { __audit: { describe, visible, interactive } });
  }, INTERACTIVE);
}
declare global {
  interface Window { __audit: { describe: (el: Element | null) => string; visible: (el: Element) => boolean; interactive: string } }
}

async function keyboard(page: Page, target: Target): Promise<void> {
  const walk = async (key: 'Tab' | 'Shift+Tab') => {
    // Tab goes on from the last focus, also after a blur; an element that is gone again sets the start.
    await page.evaluate((fromTop) => {
      const start = document.createElement('span');
      start.tabIndex = -1;
      if (fromTop) document.body.prepend(start); else document.body.append(start);
      start.focus();
      start.remove();
    }, key === 'Tab');
    const order: string[] = [];
    const hidden: string[] = [];
    let caught: string | null = null;
    let same = 0;
    for (let i = 0; i < 800; i += 1) {
      await page.keyboard.press(key);
      const at = await page.evaluate(() => {
        const { describe } = window.__audit;
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const { __seen: seen, __last: last } = el as HTMLElement & { __seen?: number; __last?: number };
        const box = el.getBoundingClientRect();
        const points = [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5]].map(([x, y]) => document.elementFromPoint(box.left + box.width * x!, box.top + box.height * y!));
        const covered = box.width > 1 && points.every((point) => !point || !(el.contains(point) || point.contains(el)));
        return { name: describe(el), again: seen !== undefined, still: last !== undefined, covered };
      });
      if (!at) break;
      same = at.still ? same + 1 : 0;
      // The same element after five presses: Tab does not leave it.
      if (same >= 5) { caught = at.name; break; }
      if (at.again && !at.still) break;
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('*')) delete (el as HTMLElement & { __last?: number }).__last;
        Object.assign(document.activeElement!, { __seen: 1, __last: 1 });
      });
      if (at.still) continue;
      order.push(at.name);
      if (at.covered) hidden.push(at.name);
    }
    await page.evaluate(() => { 
      for (const el of document.querySelectorAll('*')) {
        delete (el as HTMLElement & { __seen?: number }).__seen;
        delete (el as HTMLElement & { __last?: number }).__last;
      }
    });
    return { order, hidden, caught };
  };
  const forward = await walk('Tab');
  const back = await walk('Shift+Tab');
  const pointerOnly = await page.evaluate(() => {
    const { describe, visible, interactive } = window.__audit;
    const found = new Map<string, number>();
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      if (!visible(el) || el.closest('.xterm, .monaco-editor, svg *')) continue;
      const props = Object.entries(el).find(([name]) => name.startsWith('__reactProps$'))?.[1] as { onClick?: unknown } | undefined;
      const pointer = getComputedStyle(el).cursor === 'pointer' && getComputedStyle(el.parentElement!).cursor !== 'pointer';
      if (!props?.onClick && !pointer) continue;
      // Reachable itself, inside something reachable, or only a wider area around the one control it has.
      if (el.closest(interactive) || el.closest('label') || el.querySelector(interactive)) continue;
      found.set(describe(el), (found.get(describe(el)) ?? 0) + 1);
    }
    return [...found].map(([element, count]) => ({ element, count }));
  });
  // A row that a click opens and that holds other controls is reachable only through them.
  const clickAround = await page.evaluate(() => {
    const { describe, visible, interactive } = window.__audit;
    return [...document.querySelectorAll<HTMLElement>('body div, body li, body tr, body span, body article, body section')].filter((el) => {
      const props = Object.entries(el).find(([name]) => name.startsWith('__reactProps$'))?.[1] as { onClick?: unknown } | undefined;
      return props?.onClick && visible(el) && getComputedStyle(el).cursor === 'pointer' && !el.closest(interactive) && el.querySelector(interactive);
    }).map(describe).slice(0, 20);
  });
  record('keyboard', target, { address: await page.evaluate(() => location.pathname), stops: forward.order.length, stopsBack: back.order.length, order: forward.order, caught: forward.caught, caughtBack: back.caught, focusCovered: [...new Set(forward.hidden)], pointerOnly, clickAround });
}

/** The focus ring of one control of each look, and the border of each field, in all 16 looks. */
async function focusRings(page: Page, target: Target): Promise<void> {
  // After a key the browser shows the ring for a focus that a script sets.
  await page.keyboard.press('Tab');
  const count = await page.evaluate(() => {
    const { visible, interactive } = window.__audit;
    const kinds = new Set<string>();
    let n = 0;
    for (const el of document.querySelectorAll<HTMLElement>(interactive)) {
      const kind = `${el.tagName} ${el.className.toString()}`;
      if (kinds.has(kind) || !visible(el) || el.matches(':disabled') || el.closest('.xterm, .monaco-editor')) continue;
      kinds.add(kind);
      el.dataset.auditRing = String(n);
      n += 1;
    }
    return n;
  });
  const low: object[] = [];
  const borders: object[] = [];
  for (const { theme, dark } of LOOKS) {
    await setLook(page, theme, dark);
    const found = await page.evaluate(() => {
      const { describe } = window.__audit;
      const { over, layers, ratio, ring } = window.__paint;
      const rings: Array<{ element: string; ratio: number; otherSign: boolean }> = [];
      const fields: Array<{ element: string; ratio: number }> = [];
      const look = (el: Element) => { const s = getComputedStyle(el); return [s.backgroundColor, s.borderColor, s.color, s.textDecorationLine].join(); };
      // A field is often drawn by a box around it: the element and the boxes that hold nothing but this field.
      const frames = (el: HTMLElement) => {
        const found = [el];
        for (let box = el.parentElement; box && found.length < 6 && box.getBoundingClientRect().height < Math.max(el.getBoundingClientRect().height + 120, 60); box = box.parentElement) found.push(box);
        return found;
      };
      const around = (el: HTMLElement) => frames(el).slice(1).map((box) => { const s = getComputedStyle(box); return [s.boxShadow, s.borderColor, s.outlineColor, s.outlineStyle, s.backgroundColor].join(); }).join('|');
      for (const el of document.querySelectorAll<HTMLElement>('[data-audit-ring]')) {
        (document.activeElement as HTMLElement | null)?.blur();
        const before = look(el);
        const aroundBefore = around(el);
        if (el.matches('input, select, textarea, [contenteditable="true"]')) {
          const value = Math.max(...frames(el).map((box) => {
            const style = getComputedStyle(box);
            const behind = over(layers(box.parentElement));
            const edge = Number.parseFloat(style.borderTopWidth) > 0 || Number.parseFloat(style.borderBottomWidth) > 0 ? ratio(over([...layers(box.parentElement), style.borderBottomColor]), behind) : 1;
            return Math.max(edge, ratio(over(layers(box)), behind));
          }));
          if (value < 3 && !el.matches('[type="checkbox"], [type="radio"], [type="range"]')) fields.push({ element: describe(el), ratio: Number(value.toFixed(2)) });
        }
        el.focus({ preventScroll: true });
        if (document.activeElement !== el) continue;
        const value = ring(el);
        if (value < 3) rings.push({ element: describe(el), ratio: Number(value.toFixed(2)), otherSign: look(el) !== before || around(el) !== aroundBefore });
      }
      return { rings, fields };
    });
    low.push(...found.rings.map((ring) => ({ theme, mode: dark ? 'dark' : 'light', ...ring })));
    borders.push(...found.fields.map((field) => ({ theme, mode: dark ? 'dark' : 'light', ...field })));
  }
  await setLook(page, 'ledger', false);
  record('focus', target, { kinds: count, below3: low });
  record('field-borders', target, { below3: borders });
}

async function states(page: Page, cdp: CDPSession, target: Target): Promise<void> {
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const force = async (pseudos: string[]) => {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'a, button, input, select, textarea, summary, [role="button"], [role="tab"]' });
    await Promise.all(nodeIds.map((nodeId) => cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: pseudos })));
  };
  const low: Record<string, Record<string, string[]>> = {};
  for (const [state, pseudos] of Object.entries({ rest: [], hover: ['hover'], pressed: ['hover', 'active'] })) {
    await force(pseudos);
    low[state] = {};
    for (const { theme, dark } of LOOKS) {
      await setLook(page, theme, dark);
      const found = await lowContrast(page);
      // At rest axe has measured it; here it is the list to subtract.
      const fresh = state === 'rest' ? found : found.filter((line) => !low.rest![`${theme}-${dark ? 'dark' : 'light'}`]?.some((known) => known.split('"')[1] === line.split('"')[1]));
      if (fresh.length > 0) low[state]![`${theme}-${dark ? 'dark' : 'light'}`] = fresh.slice(0, 12);
    }
  }
  await force([]);
  await setLook(page, 'ledger', false);
  const marks = await page.evaluate(() => {
    const { describe, visible } = window.__audit;
    const disabled = [...document.querySelectorAll('button:disabled, input:disabled, select:disabled, [aria-disabled="true"]')].filter(visible).map(describe);
    const selected = [...document.querySelectorAll('[aria-selected="true"], [aria-current]:not([aria-current="false"]), [aria-pressed="true"], [aria-checked="true"]')].filter(visible).map(describe);
    return { disabled, selected };
  });
  record('states', target, { hoverBelow45: low.hover, pressedBelow45: low.pressed, ...marks });
}

async function targets(page: Page, target: Target): Promise<void> {
  const limit = target.surface === 'desktop' ? 24 : 44;
  const small = await page.evaluate((size) => {
    const { describe, visible, interactive } = window.__audit;
    return [...document.querySelectorAll<HTMLElement>(interactive)].filter((el) => visible(el) && !el.closest('.xterm, .monaco-editor, .sr-only')).flatMap((el) => {
      // The label of a checkbox belongs to its target; a link inside a sentence is exempt.
      const box = (el.closest('label') ?? el).getBoundingClientRect();
      if (box.width >= size && box.height >= size) return [];
      if (box.width <= 1 || (el.tagName === 'A' && getComputedStyle(el).display === 'inline' && el.parentElement!.textContent!.trim() !== el.textContent!.trim())) return [];
      return [{ element: describe(el), width: Math.round(box.width), height: Math.round(box.height) }];
    });
  }, limit);
  const tooClose = (await runAxe(page, { rules: ['target-size'] })).flatMap(({ nodes }) => nodes.map((node) => node.target));
  record('targets', target, { limit, small, belowWithoutSpacing: tooClose });
}

async function zoom(page: Page, target: Target, size: { width: number; height: number }): Promise<void> {
  const problems = () => page.evaluate(() => {
    const { describe } = window.__audit;
    const found: string[] = [];
    const sideways = document.documentElement.scrollWidth - window.innerWidth;
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      if (el instanceof SVGElement || el.tagName === 'INPUT' || el.closest('.monaco-editor, .xterm, .sr-only') || el.getClientRects().length === 0 || el.clientWidth <= 2) continue;
      const style = getComputedStyle(el);
      const wide = el.scrollWidth - el.clientWidth;
      const high = el.scrollHeight - el.clientHeight;
      const clips = (value: string) => value === 'hidden' || value === 'clip';
      if (wide > 2 && (style.overflowX === 'auto' || style.overflowX === 'scroll')) found.push(`scrolls sideways by ${wide} px: ${describe(el)}`);
      const hasText = [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== '');
      if (hasText && wide > 2 && clips(style.overflowX)) found.push(`${style.textOverflow === 'ellipsis' ? 'shortened' : 'cut'} by ${wide} px: ${describe(el)}`);
      if (hasText && high > 4 && clips(style.overflowY) && style.webkitLineClamp === 'none') found.push(`cut in height by ${high} px: ${describe(el)}`);
    }
    const outside = [...document.querySelectorAll(window.__audit.interactive)].filter((el) => {
      const box = el.getBoundingClientRect();
      return window.__audit.visible(el) && (box.left >= window.innerWidth || box.right <= 0) && !el.closest('[class*="overflow-x-auto"]');
    }).map(describe);
    return { sideways, found: [...new Set(found)].slice(0, 40), outside: [...new Set(outside)].slice(0, 20) };
  });
  const result: Record<string, unknown> = { [String(size.width)]: await problems() };
  for (const [name, width] of [['640', 640], ['320', 320]] as const) {
    await page.setViewportSize({ width, height: 512 });
    await page.waitForTimeout(300);
    result[name] = await problems();
    await page.screenshot({ path: join(OUT, 'pictures', `zoom-${name}-${target.id.replace(/\W+/g, '-')}.png`) });
  }
  await page.setViewportSize(size);
  const before = await page.evaluate(() => {
    const texts: Array<{ el: HTMLElement; size: number; letters: number }> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement!;
      const letters = node.textContent!.trim().length;
      if (letters > 0 && !el.closest('script, style, noscript, .sr-only') && window.__audit.visible(el)) texts.push({ el, size: Number.parseFloat(getComputedStyle(el).fontSize), letters });
    }
    document.documentElement.style.fontSize = '200%';
    const fixed = texts.filter(({ el, size: old }) => Number.parseFloat(getComputedStyle(el).fontSize) < old * 1.5);
    const sum = (list: typeof texts) => list.reduce((total, { letters }) => total + letters, 0);
    return { letters: sum(texts), lettersWithFixedSize: sum(fixed), smallest: Math.min(...texts.map(({ size: old }) => old)) };
  });
  await page.waitForTimeout(200);
  result['text-200'] = await problems();
  await page.screenshot({ path: join(OUT, 'pictures', `text-200-${target.id.replace(/\W+/g, '-')}.png`) });
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  record('zoom', target, { ...result, fixedText: before });
}

async function motion(page: Page, target: Target): Promise<void> {
  // The fixtures stop every movement with a style sheet of their own; here it must run.
  await page.evaluate(() => { for (const style of document.querySelectorAll('style')) if (/animation: none !important/.test(style.textContent ?? '')) style.remove(); });
  const running = () => page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === 'running').map((animation) => {
    const effect = animation.effect as KeyframeEffect | null;
    const timing = effect?.getComputedTiming();
    const frames = effect?.getKeyframes() ?? [];
    return {
      name: (animation as CSSAnimation).animationName ?? 'transition', element: window.__audit.describe(effect?.target ?? null),
      forever: timing?.iterations === Infinity, seconds: Number(timing?.duration ?? 0) / 1000, changes: [...new Set(frames.flatMap((frame) => Object.keys(frame).filter((key) => !['offset', 'computedOffset', 'easing', 'composite'].includes(key))))],
    };
  }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(400);
  const reduced = (await running()).filter(({ forever, seconds }) => forever || seconds > 0.01);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForTimeout(400);
  const normal = await running();
  const long = normal.filter(({ forever, seconds }) => forever || seconds > 5);
  record('motion', target, { runningUnderReducedMotion: reduced, longerThan5Seconds: long, flashing: normal.filter(({ forever, seconds, changes }) => forever && seconds < 0.34 && changes.includes('opacity')) });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
}

async function colors(page: Page, cdp: CDPSession, target: Target): Promise<void> {
  const file = (name: string) => join(OUT, 'pictures', `${name}-${target.id.replace(/\W+/g, '-')}.png`);
  const signs = () => page.evaluate(() => {
    const { describe, visible } = window.__audit;
    return [...document.querySelectorAll<HTMLElement>('body *')].filter((el) => {
      const box = el.getBoundingClientRect();
      const { backgroundColor, borderRadius } = getComputedStyle(el);
      return !el.childElementCount && !el.textContent!.trim() && visible(el) && box.width >= 4 && box.width <= 16 && Math.abs(box.width - box.height) < 2
        && Number.parseFloat(borderRadius) > 0 && backgroundColor !== 'rgba(0, 0, 0, 0)' && !(el instanceof SVGElement);
    }).map((el) => {
      const words = (node: Element | null) => node && (node.getAttribute('aria-label') ?? node.getAttribute('title') ?? node.querySelector('.sr-only')?.textContent);
      const named = words(el) ?? words(el.parentElement);
      const control = el.closest(window.__audit.interactive);
      let surface = el.parentElement;
      while (surface?.parentElement && /^(rgba\(0, 0, 0, 0\)|transparent)$/.test(getComputedStyle(surface).backgroundColor)) surface = surface.parentElement;
      const behind = getComputedStyle(surface ?? document.body).backgroundColor;
      return { element: describe(el.parentElement), color: getComputedStyle(el).backgroundColor, behind, words: named ?? null, insideControl: control !== null, textBeside: (el.parentElement?.textContent ?? '').trim().slice(0, 40) };
    });
  });
  const dots = await signs();
  for (const type of ['deuteranopia', 'protanopia'] as const) {
    await cdp.send('Emulation.setEmulatedVisionDeficiency', { type });
    await page.screenshot({ path: file(type) });
  }
  await cdp.send('Emulation.setEmulatedVisionDeficiency', { type: 'none' });
  await page.emulateMedia({ forcedColors: 'active', contrast: 'more' });
  await page.waitForTimeout(150);
  await page.screenshot({ path: file('forced-colors') });
  // A dot that gets the color of the surface behind it cannot be seen any more.
  const left = (await signs()).filter(({ color, behind }) => color !== behind).length;
  const forcedFocus = await page.evaluate(() => {
    const el = [...document.querySelectorAll<HTMLElement>('button')].find(window.__audit.visible);
    el?.focus();
    const style = el ? getComputedStyle(el) : null;
    // Forced colors take every box-shadow away, so a ring made of one is gone.
    return style && { outline: `${style.outlineStyle} ${style.outlineWidth}`, boxShadow: style.boxShadow };
  });
  await page.emulateMedia({ forcedColors: 'none', contrast: 'no-preference' });
  record('color-alone', target, { dots, dotsWithoutWords: dots.filter(({ words, textBeside }) => !words && !textBeside) });
  record('forced-colors', target, { dots: dots.length, dotsLeft: left, focusOfFirstButton: forcedFocus });
}

async function measureAll(page: Page, target: Target, size: { width: number; height: number }): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await installTools(page);
  record('axe', target, { violations: await runAxe(page, { bestPractice: true }) });
  await targets(page, target);
  await colors(page, cdp, target);
  await states(page, cdp, target);
  await focusRings(page, target);
  await motion(page, target);
  await zoom(page, target, size);
  // Last: a key may open something.
  await keyboard(page, target);
}

const json = (page: Page, path: string | RegExp, body: unknown) => page.route(path, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: body }) : route.fallback()));
const AT = '2026-12-23T12:00:00.000Z';
const ranked = (issueId: string, rank: number) => ({
  issueId, title: `Keep the page readable (${issueId})`, rank, place: rank, line: rank, wait: null, frees: [], blockers: [], heldZones: [], size: 'M', importance: 'medium', score: 90 - rank, condition: 'ok',
  dependsOn: [], effectiveZones: [], suggestedZones: [], why: 'Other pages wait for this one.', gate: 'auto', planning: 'planned', isEpic: false, inPipeline: false, hasPrd: false, ready: true,
  state: { ready: true, planned: true, parked: false, vetoed: false, blocksMain: false, inPipeline: false, released: true, objection: false, epic: false, gate: 'auto' },
});
const BOOK = {
  id: 'book-active', name: 'December intake', status: 'ready', phase: 'active', queuePosition: 1, finished: false, settings: { laneAConcurrency: 2, posture: 'open' }, createdAt: AT, updatedAt: AT,
  items: [{ issue: 'PAN-301', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: AT, addedBy: 'operator' }],
  progress: { total: 1, landed: 0, drained: false, items: [{ issue: 'PAN-301', closed: false, parked: false, terminal: false }] }, validation: { blocks: [], warns: [] },
};

/** Short seeds after the specs of each page; the other paths open empty and are recorded with `seeded: false`. */
const SEEDS: Record<string, (page: Page) => Promise<void>> = {
  backlog: async (page) => {
    await json(page, '**/api/backlog/sequence*', { nodes: [1, 2, 3, 4].map((n) => ranked(`PAN-730${n}`, n)), edges: [], zones: [], unranked: [], project: 'overdeck', autoPickupBacklog: false, slots: { inUse: 4, free: 1 } });
    await json(page, '**/api/backlog/sequencer-status*', { running: false, total: 0, processed: 0, startedAt: null });
    await json(page, '**/api/orders*', { books: [] });
  },
  flywheel: async (page) => {
    await json(page, '**/api/flywheel/status', JSON.parse(readFileSync(join(HERE, 'fixtures/flywheel-board-status.json'), 'utf8')));
    await json(page, /\/api\/orders(\?|$)/, { books: [BOOK] });
    await json(page, '**/api/merge-train/config', { auto_pickup_backlog: false, require_uat_before_merge: true, merge_train_enabled: true, batch_size: 3, batch_wait_minutes: 30 });
    await json(page, '**/api/merge-train/board*', { masterEnabled: true, projects: [] });
  },
  orders: async (page) => {
    await json(page, '**/api/registered-projects', [{ key: 'overdeck', name: 'Overdeck', path: '/home/dev/overdeck' }]);
    await json(page, /\/api\/orders(\?|$)/, { books: [{ ...BOOK, project: 'overdeck', projectName: 'Overdeck' }], project: 'overdeck', projectName: 'Overdeck', reading: 0, failed: [] });
  },
  health: async (page) => {
    await json(page, '**/api/health/agents', ['healthy', 'idle', 'waiting', 'warning', 'stalled'].map((status, n) => ({ id: `agent-pan-${n}`, status, reasons: [] })));
    await json(page, '**/api/specialists/projects', []);
  },
};

const TABS: ThemePage[] = Object.entries(TAB_PATHS).map(([tab, path]) => ({
  id: `tab-${tab}`, viewport: DESKTOP, open: async (page, baseUrl) => {
    await seedEmptySnapshot(page);
    await page.addInitScript(() => {
      localStorage.setItem('overdeck:ui-mode', 'advanced');
      localStorage.setItem('overdeck:bots-hint-seen', '1');
    });
    await page.routeWebSocket(/\/ws\/rpc/, (ws) => ws.close());
    // Without this an experimental page sends the browser to Home.
    await page.route('**/api/settings', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const fetched = await fetchForRoute(route, (response) => response.json() as Promise<object>);
      if (fetched) await route.fulfill({ response: fetched.response, json: { ...fetched.body, experimental: { experimentalFeatures: true } } });
    });
    await SEEDS[tab]?.(page);
    await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('main, [role="main"], #root > *').first()).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_500);
  },
}));

test.describe('desktop', () => {
  let dashboard: IsolatedDashboard;
  test.beforeAll(async () => {
    mkdirSync(join(OUT, 'pictures'), { recursive: true });
    dashboard = await startLookDashboard();
  });
  test.afterAll(async () => { await dashboard?.stop(); });

  for (const themePage of [...THEME_PAGES, ...SIMPLE_PAGES, ...TABS]) {
    // `narrow` is the desktop page in a narrow window; a phone gets another page.
    const phone = themePage.id.startsWith('phone');
    const seeded = !themePage.id.startsWith('tab-') || themePage.id.slice(4) in SEEDS;
    test(`measures ${themePage.id}`, async ({ browser }) => {
      await withLookPage(browser, dashboard.baseUrl, themePage, 'light', (page) => measureAll(page, { id: themePage.id, surface: phone ? 'phone view' : 'desktop', seeded }, themePage.viewport));
    });
  }

  test('dialogs and menus give the focus back', async ({ browser }) => {
    const found: object[] = [];
    const focus = (page: Page) => page.evaluate(() => window.__audit.describe(document.activeElement));
    /** Opens it, presses Escape and names the element with the focus; then opens it again and presses Tab eight times. */
    const check = async (page: Page, name: string, opener: string | null, openIt: () => Promise<unknown>, inside: string) => {
      try {
        if (opener) await page.locator(opener).first().focus();
        const before = await focus(page);
        await openIt();
        await page.locator(inside).first().waitFor({ state: 'visible', timeout: 6_000 });
        const first = await focus(page);
        const movedIn = await page.evaluate((selector) => Boolean(document.activeElement?.closest(selector)), inside);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(400);
        const closed = !await page.locator(inside).first().isVisible();
        const after = await focus(page);
        if (closed) {
          if (opener) await page.locator(opener).first().focus();
          await openIt();
          await page.locator(inside).first().waitFor({ state: 'visible', timeout: 6_000 });
        }
        let left = false;
        for (let i = 0; i < 8; i += 1) {
          await page.keyboard.press('Tab');
          left ||= await page.evaluate((selector) => !document.activeElement?.closest(selector) && document.activeElement !== document.body, inside);
        }
        await page.keyboard.press('Escape');
        await page.waitForTimeout(400);
        found.push({ name, before, focusWhenOpen: first, focusMovesIn: movedIn, tabLeaves: left, closedByEscape: closed, focusAfterEscape: after, givenBack: after === before });
      } catch (error) {
        found.push({ name, notMeasured: String(error).split('\n')[0] });
      }
    };
    const page = (id: string) => THEME_PAGES.find((entry) => entry.id === id)!;
    await withLookPage(browser, dashboard.baseUrl, page('project-home'), 'light', async (p) => {
      await installTools(p);
      await check(p, 'command palette', '[data-testid="topbar-search"]', () => p.keyboard.press('Enter'), '[cmdk-root], [role="dialog"]');
      await check(p, 'agents menu', '[data-testid="agents-menu-trigger"]', () => p.keyboard.press('Enter'), '[role="menu"], [role="dialog"]');
      await check(p, 'Needs you', '[data-testid="flywheel-needs-you-indicator"]', () => p.keyboard.press('Enter'), '[role="dialog"]');
      await check(p, 'system health', '[data-testid="system-health-pill"]', () => p.keyboard.press('Enter'), '[role="dialog"]');
      await check(p, 'issue drawer', `${'[data-testid="project-home"]'} a[href*="/issues/"]`, () => p.keyboard.press('Enter'), '[data-testid="issue-drawer"]');
    });
    await withLookPage(browser, dashboard.baseUrl, page('conversation'), 'light', async (p) => {
      await installTools(p);
      await check(p, 'model picker', 'button[title^="Model"], button[aria-label^="Model"], [data-testid*="model-picker"]', () => p.keyboard.press('Enter'), '[data-testid="model-picker-dropdown"]');
      await check(p, 'conversation menu', '[class*="conversationHeader"] button[aria-haspopup="menu"]', () => p.keyboard.press('Enter'), '[role="menu"]');
      // In and out of the message box with the keyboard alone.
      const box = p.locator('[contenteditable="true"]').first();
      await box.focus();
      await p.keyboard.type('hello');
      const typed = await box.innerText();
      await p.keyboard.press('Tab');
      const forward = await focus(p);
      await box.focus();
      await p.keyboard.press('Shift+Tab');
      found.push({ name: 'message box', typed, afterTab: forward, afterShiftTab: await focus(p) });
    });
    await withLookPage(browser, dashboard.baseUrl, page('settings'), 'light', async (p) => {
      await installTools(p);
      await check(p, 'dialog window', 'button:has-text("Preview dialog")', () => p.keyboard.press('Enter'), '[role="dialog"]');
    });
    record('dialogs', { id: 'dialogs', surface: 'desktop', seeded: true }, { found });
  });

  test('the terminal lets the keyboard out', async ({ browser }) => {
    const conversation = THEME_PAGES.find((entry) => entry.id === 'conversation')!;
    await withLookPage(browser, dashboard.baseUrl, { ...conversation, open: async (page, baseUrl, mode) => {
      await page.routeWebSocket(/\/ws\/terminal/, (ws) => { ws.send(`\u0000${JSON.stringify({ type: 'snapshot', cols: 80, rows: 24, data: 'npm test\r\n$ ' })}`); });
      await conversation.open(page, baseUrl, mode);
    } }, 'light', async (page) => {
      await installTools(page);
      await page.getByRole('tab', { name: 'Terminal' }).click();
      const input = page.locator('.xterm-helper-textarea').first();
      await input.waitFor({ state: 'attached', timeout: 30_000 });
      const ways: object[] = [];
      for (const keys of [['Tab'], ['Shift+Tab'], ['Escape'], ['Escape', 'Tab'], ['F6'], ['Control+Tab'], ['Control+Shift+Tab'], ['Control+m', 'Tab'], ['Shift+Escape', 'Tab']]) {
        await input.focus();
        for (const key of keys) await page.keyboard.press(key);
        await page.waitForTimeout(150);
        ways.push({ keys: keys.join(' then '), focus: await page.evaluate(() => window.__audit.describe(document.activeElement)), out: await page.evaluate(() => !document.activeElement?.closest('.xterm')) });
      }
      const screenReader = await page.evaluate(() => ({ accessibilityTree: document.querySelector('.xterm-accessibility') !== null, textForReaders: document.querySelector('.xterm-screen')?.textContent?.trim().slice(0, 80) ?? '' }));
      record('terminal', { id: 'terminal', surface: 'desktop', seeded: true }, { ways, screenReader });
    });
  });
});

test.describe('phone screens', () => {
  // One worker for all of them: each worker would build the screens again.
  test.describe.configure({ mode: 'serial' });
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    mkdirSync(join(OUT, 'pictures'), { recursive: true });
    await servePhoneScreens();
  });
  test.afterAll(stopPhoneScreens);

  const SHELL = ['/shell/machines', '/shell/pair', '/shell/sign-in', '/shell/launch', '/shell/removed', '/shell/settings', '/shell/web-pair', '/shell/statuses'];
  const WEB = ['/m?tab=home', '/m?tab=projects', '/m?tab=projects&project=alpha', '/m?tab=tools', '/m', '/m?tab=to-approve', '/m?tab=conversations', '/m/pipeline', '/m/browser', '/m?tab=usage', '/m/pipeline?issue=PAN-90001', '/m?conversation=conv-2'];
  for (const screen of [...SHELL, ...WEB]) {
    test(`measures ${screen}`, async ({ browser }) => {
      const { context, page } = await newPhone(browser);
      try {
        await openPhone(page, screen);
        await measureAll(page, { id: screen, surface: screen.startsWith('/shell') ? 'phone app' : 'phone view', seeded: true }, { width: 390, height: 844 });
      } finally {
        await context.close();
      }
    });
  }

  test('phone sheets give the focus back', async ({ browser }) => {
    const { context, page } = await newPhone(browser);
    const found: object[] = [];
    try {
      for (const [screen, name] of [['/m?tab=home', 'Settings'], ['/m?conversation=conv-2', null], ['/shell/theme-sheet', null]] as const) {
        await openPhone(page, screen);
        await installTools(page);
        const focus = () => page.evaluate(() => window.__audit.describe(document.activeElement));
        const buttons = name ? page.getByRole('button', { name, exact: true }) : page.locator('button[aria-haspopup]');
        if (await buttons.count() > 0 && !await page.getByRole('dialog').first().isVisible()) {
          await buttons.first().focus();
          await page.keyboard.press('Enter');
        }
        const before = name ?? 'the button that opens it';
        const sheet = page.locator('[role="dialog"], [role="menu"]').first();
        const opened = await sheet.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false);
        const whenOpen = await focus();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(400);
        found.push({ screen, before, opened, focusWhenOpen: whenOpen, closedByEscape: opened && !await sheet.isVisible(), focusAfterEscape: await focus() });
      }
    } finally {
      await context.close();
    }
    record('dialogs', { id: 'phone-sheets', surface: 'phone view', seeded: true }, { found });
  });
});
