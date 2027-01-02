/**
 * PAN-7134 NFR-1: Ledger and Broadsheet look as they did before the Blueprint theme.
 *
 * Opens the ten pages of `fixtures/theme-pages.ts` in both themes and both modes and compares the
 * computed colors, borders, shadows and type of every visible element with a test id, and of every
 * required probe, with `docs/design/pan-7134/look-baseline.json`. Runs against its own isolated
 * dashboard; `npm run build` first.
 *
 * The baseline is a recording of the code without the PAN-7134 style changes: first before the first
 * of them, and again from main when PAN-7212 put the connection sign in the health dot's place. PAN-7945
 * moved the recorded phone header, as it was, from Needs you to Home. A later change that alters one
 * of these elements on purpose records it again and commits the JSON, as PAN-8430 did for its contrast:
 *
 *   PAN_7134_WRITE=1 npx playwright test tests/pan-7134-theme-parity.spec.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { IsolatedDashboard } from './fixtures/isolated-dashboard.js';
import { REQUIRED_PROBES, setLook, startLookDashboard, THEME_PAGES, UNPROBED, withLookPage, type ThemePage } from './fixtures/theme-pages.js';

const BASELINE_DIR = new URL('../../../../docs/design/pan-7134/', import.meta.url);
const BASELINE = new URL('look-baseline.json', BASELINE_DIR);
const WRITE = process.env.PAN_7134_WRITE === '1';

const LOOKS = (['ledger', 'broadsheet'] as const).flatMap((theme) => (['light', 'dark'] as const).map((mode) => ({ theme, mode })));

/** Values of an element, in this order. SVG shapes also have the last two. */
const PROPERTIES = [
  'color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'box-shadow', 'outline-color', 'border-radius', 'font-size', 'font-weight', 'fill', 'stroke',
];

/** Test id or probe name to the distinct styles of its elements; repeated ids are one entry. */
type Look = Record<string, string[]>;
type PageLooks = Record<string, Look>;
/** Page id, then `theme / mode`, then test id or probe, then indexes into `styles`. */
interface Baseline { commit: string; properties: string[]; styles: string[]; pages: Record<string, Record<string, Record<string, number[]>>> }

/** Settles when two reads 500 ms apart see the same elements. */
async function settle(page: Page): Promise<void> {
  // These pages have no live connection, so an open Activity feed shows its loading rows for 5 s first (PAN-7515).
  await expect(page.getByTestId('activity-feed-loading')).toHaveCount(0, { timeout: 30_000 });
  const visible = () => page.evaluate(() => [...document.querySelectorAll('[data-testid]')].filter((el) => el.checkVisibility()).map((el) => el.getAttribute('data-testid')).join());
  let last = await visible();
  await expect.poll(async () => {
    const now = await visible();
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [500], timeout: 20_000 }).toBe(true);
}

async function readLook(page: Page, themePage: ThemePage, theme: string, mode: string): Promise<Look> {
  await setLook(page, theme, mode === 'dark');
  const look = await page.evaluate(({ properties, skip, wanted }) => {
    const root = document.documentElement;
    if (root.dataset.theme !== wanted.theme || root.classList.contains('dark') !== (wanted.mode === 'dark')) {
      throw new Error(`the page changed the look to ${root.dataset.theme} ${root.className}`);
    }
    const out: Record<string, string[]> = {};
    for (const el of document.querySelectorAll<HTMLElement>('[data-testid]')) {
      const id = el.dataset.testid!;
      if (/^theme-(card|specimen)-/.test(id) || (skip && el.closest(skip))) continue;
      if (!el.checkVisibility({ visibilityProperty: true }) || /^\s*\d{1,2}:\d{2}/.test(el.textContent ?? '')) continue;
      const style = window.__look(el, properties);
      out[id] ??= [];
      if (!out[id].includes(style)) out[id].push(style);
    }
    return out;
  }, { properties: PROPERTIES, skip: themePage.skip, wanted: { theme, mode } });
  const missing: string[] = [];
  for (const probe of REQUIRED_PROBES.filter(({ page: id }) => id === themePage.id)) {
    const elements = page.locator(probe.selector);
    const styles = await elements.evaluateAll((found, properties) => [...new Set(found.map((el) => window.__look(el, properties)))], PROPERTIES);
    if (styles.length === 0) missing.push(`required probe "${probe.name}" matches nothing (${probe.selector})`);
    look[`probe: ${probe.name}`] = styles;
  }
  if (missing.length > 0) throw new Error(`${themePage.id} / ${theme} / ${mode}: ${missing.join('; ')}`);
  for (const styles of Object.values(look)) styles.sort();
  return look;
}

declare global {
  interface Window { __look: (el: Element, properties: string[]) => string }
}

/** Defines `window.__look`: the values joined with ` | `. */
async function installReader(page: Page): Promise<void> {
  await page.evaluate(() => {
    /** A layer that is transparent or has no size draws nothing, so it is not a difference. */
    const shadow = (value: string) => {
      const layers = value.split(/,(?![^(]*\))/).map((layer) => layer.trim());
      const drawn = layers.filter((layer) => {
        const lengths = layer.replace(/[a-z-]+\([^)]*\)/g, '').match(/-?[\d.]+px/g) ?? [];
        return lengths.some((length) => Number.parseFloat(length) !== 0) && !/rgba\([^)]*, 0\)|\/ 0\)/.test(layer);
      });
      return drawn.join(', ') || 'none';
    };
    window.__look = (el, properties) => {
      const style = getComputedStyle(el);
      return properties
        .filter((name) => (name !== 'fill' && name !== 'stroke') || el instanceof SVGElement)
        .map((name) => (name === 'box-shadow' ? shadow(style.boxShadow) : style.getPropertyValue(name)))
        .join(' | ');
    };
  });
}

/**
 * New tokens of PAN-7134 and the token each one equals in the existing themes, so a site that
 * changes from the old to the new one keeps its color. `null` means the token is not set there and
 * the site's own fallback applies. Until the tokens exist, none is set and there is nothing to compare.
 */
const IDENTITY: Record<string, string | null> = {
  '--activity': '--primary', '--nav': '--card', '--chrome': '--background', '--chrome-phone': '--card',
  '--chrome-foreground': '--foreground', '--chrome-muted-foreground': '--muted-foreground', '--chrome-border': '--border',
  '--chrome-control': '--card', '--chrome-hover': '--accent', '--chrome-muted': '--muted', '--chrome-ring': '--ring',
  '--chrome-mark': '--primary', '--chrome-live': '--state-live', '--chrome-live-foreground': '--state-live-foreground', '--chrome-waiting-foreground': '--state-waiting-foreground', '--chrome-needs-you': '--state-needs-you',
  '--chrome-success': '--success', '--chrome-warning': '--warning', '--chrome-warning-foreground': '--warning-foreground',
  '--chrome-destructive': '--destructive', '--chrome-primary-ink': '--primary-ink', '--chrome-success-foreground': '--success-foreground', '--chrome-destructive-foreground': '--destructive-foreground', '--chrome-lockup': null, '--chrome-lockup-mark': null, '--selection': null,
  '--selection-foreground': null, '--selection-rail': null, '--selection-rail-width': null, '--bubble-user': null,
  '--step-done': null, '--extension-badge-ink': null, '--viewer-done': null, '--viewer-live': null, '--viewer-warning': null, '--viewer-broken': null,
  '--viewer-head': null, '--viewer-export': null,
};

async function identityProblems(page: Page): Promise<string[]> {
  return page.evaluate((identity) => {
    const root = getComputedStyle(document.documentElement);
    const value = (token: string) => root.getPropertyValue(token).trim();
    const equal = Object.entries(identity).filter((pair): pair is [string, string] => pair[1] !== null);
    if (equal.every(([token]) => value(token) === '')) return [];
    const box = document.body.appendChild(document.createElement('i'));
    const color = (token: string) => { box.style.color = `var(${token})`; return getComputedStyle(box).color; };
    const problems = equal
      .filter(([token, old]) => value(token) === '' || color(token) !== color(old))
      .map(([token, old]) => `${token} is ${value(token) || 'not set'} (${color(token)}); it must equal ${old} (${color(old)})`);
    for (const [token, old] of Object.entries(identity)) if (old === null && value(token) !== '') problems.push(`${token} is ${value(token)}; it must not be set`);
    box.remove();
    return problems;
  }, IDENTITY);
}

async function recordPage(browser: Browser, baseUrl: string, themePage: ThemePage): Promise<PageLooks> {
  const looks: PageLooks = {};
  await withLookPage(browser, baseUrl, themePage, 'light', async (page) => {
    await settle(page);
    await installReader(page);
    for (const { theme, mode } of LOOKS) {
      looks[`${theme} / ${mode}`] = await readLook(page, themePage, theme, mode);
      expect(await identityProblems(page), `${themePage.id} / ${theme} / ${mode}: identity tokens`).toEqual([]);
    }
  });
  // A page that ignored `setLook` would record one theme or mode twice.
  expect(new Set(Object.values(looks).map((look) => JSON.stringify(look))).size, `${themePage.id}: distinct looks`).toBe(LOOKS.length);
  return looks;
}

/** One line per changed value: `page / theme / mode / test id / property: before → after`. */
function differences(where: string, before: Look, after: Look): string[] {
  const lines: string[] = [];
  for (const [id, styles] of Object.entries(before)) {
    const now = after[id];
    if (!now) { lines.push(`${where} / ${id}: not on the page any more`); continue; }
    const lost = styles.filter((style) => !now.includes(style));
    const added = now.filter((style) => !styles.includes(style));
    if (lost.length === 0) {
      lines.push(...added.map((style) => `${where} / ${id}: an element has a new look → ${style}`));
      continue;
    }
    for (const style of lost) {
      const old = style.split(' | ');
      const changes = (candidate: string) => candidate.split(' | ').flatMap((value, i) => (value === old[i] ? [] : [{ property: PROPERTIES[i], from: old[i], to: value }]));
      // Several elements share the id: compare with the look that is closest.
      const nearest = (added.length > 0 ? added : now).map(changes).sort((a, b) => a.length - b.length)[0]!;
      lines.push(...nearest.map(({ property, from, to }) => `${where} / ${id} / ${property}: ${from} → ${to}`));
    }
  }
  return lines;
}

let dashboard: IsolatedDashboard;
test.setTimeout(120_000);
test.beforeAll(async () => { dashboard = await startLookDashboard(); });
test.afterAll(async () => { await dashboard?.stop(); });

if (WRITE) {
  test('records the look of both themes', async ({ browser }) => {
    test.setTimeout(600_000);
    const recorded: Array<[id: string, looks: PageLooks]> = [];
    for (const themePage of THEME_PAGES) recorded.push([themePage.id, await recordPage(browser, dashboard.baseUrl, themePage)]);
    const styles = [...new Set(recorded.flatMap(([, looks]) => Object.values(looks).flatMap((look) => Object.values(look).flat())))].sort();
    const index = new Map(styles.map((style, i) => [style, i]));
    const compact = (look: Look) => Object.fromEntries(Object.keys(look).sort().map((id) => [id, look[id]!.map((style) => index.get(style)!)]));
    const baseline: Baseline = {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8' }).trim(),
      properties: PROPERTIES,
      styles,
      pages: Object.fromEntries(recorded.map(([id, looks]) => [id, Object.fromEntries(Object.entries(looks).map(([look, ids]) => [look, compact(ids)]))])),
    };
    mkdirSync(BASELINE_DIR, { recursive: true });
    // One line per element, so a later recording has a readable diff.
    writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 1).replace(/\[\s+((?:\d+,?\s*)+)\]/g, (_, list: string) => `[${list.replace(/\s+/g, '')}]`)}\n`);
  });
} else {
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline;
  for (const themePage of THEME_PAGES) {
    test(`${themePage.id} looks as recorded in Ledger and Broadsheet`, async ({ browser }, testInfo) => {
      const recorded = baseline.pages[themePage.id];
      expect(Object.keys(recorded ?? {}), `${themePage.id} has a baseline for every look`).toEqual(LOOKS.map(({ theme, mode }) => `${theme} / ${mode}`));
      const looks = await recordPage(browser, dashboard.baseUrl, themePage);
      const lines = Object.entries(recorded!).flatMap(([look, ids]) => {
        const before = Object.fromEntries(Object.entries(ids).map(([id, list]) => [id, list.map((i) => baseline.styles[i]!)]));
        return differences(`${themePage.id} / ${look}`, before, looks[look]!);
      });
      testInfo.annotations.push(...UNPROBED.map(({ file, site, reason }) => ({ type: 'unprobed', description: `${file}, ${site}: ${reason}` })));
      expect(lines, lines.join('\n')).toEqual([]);
    });
  }
}
