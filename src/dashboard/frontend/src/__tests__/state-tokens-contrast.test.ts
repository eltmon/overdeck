// PAN-4197 NFR-1 — every agent state `--state-*-foreground` token must stay
// readable (WCAG contrast >= 4.5:1) on the background and card surfaces of
// both themes (Ledger, Broadsheet) in both modes, and "live" must never be
// green (running is never green).
//
// Parse-and-assert like index-css-theme-scopes.test.ts: index.css is parsed
// with postcss and the surface values are read from the exact selectors that
// declare them, so a palette edit in index.css is what this test checks.
//
// PAN-6328 — `--signal-review-foreground` must stay readable on its 8% tint
// over every card/background surface.
//
// Every theme also checks each text token on each surface, plain and with an
// 8% tint (PAN-7134, PAN-8430). A see-through surface is laid over the
// background, the card and the navigation.

import { DESIGN_LANGUAGE_IDS, designTerminalPalette } from '@overdeck/contracts';
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';
import type { Rule } from 'postcss';
import tailwind from 'tailwindcss';
import config from '../../tailwind.config.js';

const CSS_PATHS = ['../index.css', '../themes/blueprint.css', '../themes/studio.css'].map((file) => path.resolve(__dirname, file));
const STATES = ['live', 'needs-you', 'stuck', 'waiting', 'done'] as const;

type Rgb = [number, number, number];

/** prop -> value per exact (whitespace-normalized) selector; the last declaration wins. */
let declsBySelector: Map<string, Map<string, string>>;

beforeAll(() => {
  const root = postcss.parse(CSS_PATHS.map((file) => readFileSync(file, 'utf8')).join('\n'));
  declsBySelector = new Map();
  root.walkRules((rule: Rule) => {
    for (const raw of rule.selectors) {
      const selector = raw.replace(/\s+/g, ' ').trim();
      const decls = declsBySelector.get(selector) ?? new Map<string, string>();
      rule.each((node) => {
        if (node.type === 'decl' && node.prop.startsWith('--')) decls.set(node.prop, node.value.trim());
      });
      declsBySelector.set(selector, decls);
    }
  });
});

function tokenValue(selector: string, prop: string): string {
  const value = declsBySelector.get(selector)?.get(prop) ?? declsBySelector.get(selector.replace(/^\.dark(?=\[)/, ''))?.get(prop);
  if (value === undefined) throw new Error(`theme CSS: ${selector} does not declare ${prop}`);
  const alias = /^var\((--[\w-]+)(?:, var\(--[\w-]+\))?\)$/.exec(value);
  return alias ? tokenValue(selector, alias[1]!) : value;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/** CSS Color 4: OKLCH to linear sRGB, clipped to the gamut, then to 0-255. */
function oklchToRgb(l: number, c: number, h: number): Rgb {
  const [a, b] = [c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];
  const long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ].map((linear) => {
    const v = Math.min(1, Math.max(0, linear));
    return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  }) as Rgb;
}

function parseColor(value: string): Rgb {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const hsl = /^hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%\s*\)$/i.exec(value);
  if (hsl) return hslToRgb(Number(hsl[1]), Number(hsl[2]) / 100, Number(hsl[3]) / 100);
  const oklch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/i.exec(value);
  if (oklch) return oklchToRgb(Number(oklch[1]), Number(oklch[2]), Number(oklch[3]));
  throw new Error(`unsupported color value: ${value}`);
}

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** `color-mix(in srgb, fg p%, transparent)` composited over `bg` (sRGB alpha blend). */
function tint(fg: Rgb, bg: Rgb, p: number): Rgb {
  return [0, 1, 2].map((i) => fg[i]! * p + bg[i]! * (1 - p)) as Rgb;
}

function hue([r, g, b]: Rgb): number {
  const [rn, gn, bn] = [r / 255, g / 255, b / 255];
  const max = Math.max(rn, gn, bn);
  const d = max - Math.min(rn, gn, bn);
  if (d === 0) return 0;
  const h = max === rn ? ((gn - bn) / d) % 6 : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4;
  return (h * 60 + 360) % 360;
}

/** The NFR-1 surfaces; each mode's state tokens come from its baseline scope. */
const MODES = [
  {
    mode: 'light',
    tokenScope: ':root',
    surfaces: [
      { name: 'Ledger light --background', selector: ':root', prop: '--background' },
      { name: 'Ledger light --card', selector: ':root', prop: '--card' },
      { name: 'Broadsheet light --background', selector: '[data-theme="broadsheet"]', prop: '--background' },
      { name: 'Broadsheet light --card', selector: '[data-theme="broadsheet"]', prop: '--card' },
    ],
  },
  {
    mode: 'dark',
    tokenScope: '.dark',
    surfaces: [
      { name: 'Ledger dark --background', selector: '.dark', prop: '--background' },
      { name: 'Ledger dark --card', selector: '.dark', prop: '--card' },
      { name: 'Broadsheet dark --background', selector: '.dark [data-theme="broadsheet"]', prop: '--background' },
      { name: 'Broadsheet dark --card', selector: '.dark [data-theme="broadsheet"]', prop: '--card' },
    ],
  },
] as const;

describe('index.css — agent state color tokens (PAN-4197)', () => {
  it.each(MODES)('every --state-*-foreground has >= 4.5:1 contrast on every $mode surface', ({ tokenScope, surfaces }) => {
    const failures: string[] = [];
    for (const state of STATES) {
      const prop = `--state-${state}-foreground`;
      const fg = parseColor(tokenValue(tokenScope, prop));
      for (const surface of surfaces) {
        const ratio = contrast(fg, parseColor(tokenValue(surface.selector, surface.prop)));
        if (ratio < 4.5) failures.push(`${prop} (${tokenScope}) on ${surface.name}: ${ratio.toFixed(2)}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  it.each(MODES)('declares a base token beside every foreground token in $tokenScope', ({ tokenScope }) => {
    for (const state of STATES) {
      expect(() => parseColor(tokenValue(tokenScope, `--state-${state}`))).not.toThrow();
    }
  });

  it.each(MODES)('--state-live and --state-live-foreground stay out of the green hue band in $tokenScope', ({ tokenScope }) => {
    const green: string[] = [];
    for (const prop of ['--state-live', '--state-live-foreground']) {
      const h = hue(parseColor(tokenValue(tokenScope, prop)));
      if (h >= 90 && h <= 170) green.push(`${prop} (${tokenScope}) hue ${h.toFixed(0)}°`);
    }
    expect(green).toEqual([]);
  });
});

describe('index.css — signal-review text on its 8% tint (PAN-6328)', () => {
  it.each(MODES)('--signal-review-foreground has >= 4.5:1 contrast on its 8% tint on every $mode surface', ({ tokenScope, surfaces }) => {
    const failures: string[] = [];
    const fg = parseColor(tokenValue(tokenScope, '--signal-review-foreground'));
    const signal = parseColor(tokenValue(tokenScope, '--signal-review'));
    for (const surface of surfaces) {
      const bg = parseColor(tokenValue(surface.selector, surface.prop));
      const ratio = contrast(fg, tint(signal, bg, 0.08));
      if (ratio < 4.5) failures.push(`--signal-review-foreground (${tokenScope}) on 8% tint over ${surface.name}: ${ratio.toFixed(2)}:1`);
    }
    expect(failures).toEqual([]);
  });
});

const PALETTES = DESIGN_LANGUAGE_IDS.filter((id) => id !== 'ledger' && id !== 'broadsheet');
const scopesOf = (ids: readonly string[]) => ids.flatMap((id) => [`[data-theme="${id}"]`, `.dark[data-theme="${id}"]`]);
const SCOPES = scopesOf(DESIGN_LANGUAGE_IDS);
/** The themes with a header and a selection color of their own. */
const THEMED_SCOPES = scopesOf(PALETTES);
const SURFACES = ['--background', '--nav', '--card', '--muted', '--accent', '--surface-overlay'];
/** Text tokens that badges and rows draw on the tint of their base token. */
const TINTED = ['--info', '--success', '--warning', '--destructive', '--signal-review', '--signal-cost', ...STATES.map((state) => `--state-${state}`)];

/** What a surface token paints: one color, or one for each thing that a see-through token can lie on. */
function surfaceColors(scope: string, prop: string): Array<{ name: string; rgb: Rgb }> {
  const value = tokenValue(scope, prop);
  const mix = /^color-mix\(in srgb, (black|white) ([\d.]+)%, transparent\)$/.exec(value);
  if (!mix) return [{ name: prop, rgb: parseColor(value) }];
  const over: Rgb = mix[1] === 'black' ? [0, 0, 0] : [255, 255, 255];
  return ['--background', '--card', '--nav'].map((below) => ({ name: `${prop} over ${below}`, rgb: tint(over, parseColor(tokenValue(scope, below)), Number(mix[2]) / 100) }));
}

/** The surfaces of a theme; Ledger and Broadsheet have no selection color of their own. */
const surfacesOf = (scope: string) => [...SURFACES, ...(THEMED_SCOPES.includes(scope) ? ['--selection'] : [])].flatMap((prop) => surfaceColors(scope, prop));

describe('Dashboard themes — text contrast on every surface (PAN-7134 NFR-3, PAN-8430 FR-1)', () => {
  it.each(PALETTES)('%s matches the terminal background to the sidebar in both modes', (id) => {
    for (const type of ['light', 'dark'] as const) {
      const scope = `${type === 'dark' ? '.dark' : ''}[data-theme="${id}"]`;
      expect(designTerminalPalette({ builtin: true, type }, id)?.background).toBe(tokenValue(scope, '--nav'));
    }
  });

  it.each(SCOPES)('every text token reaches 4.5:1 in %s', (scope) => {
    const color = (prop: string) => parseColor(tokenValue(scope, prop));
    const failures: string[] = [];
    const check = (label: string, fg: Rgb, bg: Rgb) => {
      const ratio = contrast(fg, bg);
      if (ratio < 4.5) failures.push(`${label}: ${ratio.toFixed(2)}:1`);
    };
    for (const { name, rgb } of surfacesOf(scope)) {
      for (const base of TINTED) {
        check(`${base}-foreground on ${name}`, color(`${base}-foreground`), rgb);
        check(`${base}-foreground on its tint over ${name}`, color(`${base}-foreground`), tint(color(base), rgb, 0.08));
      }
      if (name === '--selection') continue;
      for (const text of ['--foreground', '--body-foreground', '--muted-foreground', '--faint-foreground', '--primary-ink']) check(`${text} on ${name}`, color(text), rgb);
      check(`--primary-ink on its tint over ${name}`, color('--primary-ink'), tint(color('--primary'), rgb, 0.08));
    }
    check('--primary-foreground on --primary', color('--primary-foreground'), color('--primary'));
    for (const base of ['--success', '--destructive', '--warning', '--info']) check(`${base}-ink on ${base}`, color(`${base}-ink`), color(base));
    check('--chrome-warning-ink on --chrome-warning', color('--chrome-warning-ink'), color('--chrome-warning'));
    if (THEMED_SCOPES.includes(scope)) {
      check('--selection-foreground on --selection', color('--selection-foreground'), color('--selection'));
      check('--extension-badge-ink on --foreground', color('--extension-badge-ink'), color('--foreground'));
    }
    expect(failures).toEqual([]);
  });

  it.each(SCOPES.flatMap((scope) => ['--ring', '--field-border'].map((token) => [token, scope])))('%s reaches 3:1 in %s', (token, scope) => {
    for (const { name, rgb } of surfacesOf(scope)) expect(contrast(parseColor(tokenValue(scope, token)), rgb), `${token} on ${name}`).toBeGreaterThanOrEqual(3);
  });

  it.each(THEMED_SCOPES)('the selection rail reaches 3:1 in %s', (scope) => {
    expect(contrast(parseColor(tokenValue(scope, '--selection-rail')), parseColor(tokenValue(scope, '--selection')))).toBeGreaterThanOrEqual(3);
  });

  it.each(THEMED_SCOPES)('header text reaches 4.5:1 on the header, its field and its hover in %s', (scope) => {
    const value = (prop: string) => parseColor(tokenValue(scope, prop));
    for (const surface of ['--chrome', '--chrome-phone', '--chrome-field', '--chrome-hover']) {
      for (const text of ['--chrome-foreground', '--chrome-muted-foreground', '--chrome-warning-foreground', '--chrome-live-foreground', '--chrome-waiting-foreground', '--chrome-primary-ink', '--chrome-success-foreground', '--chrome-destructive-foreground']) {
        expect(contrast(value(text), value(surface)), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(value('--chrome-ring'), value(surface)), `--chrome-ring on ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(THEMED_SCOPES)('a working machine is blue and done is green in %s', (scope) => {
    for (const prop of ['--activity', '--state-live']) expect(hue(parseColor(tokenValue(scope, prop))), prop).toBeGreaterThan(200);
    expect(hue(parseColor(tokenValue(scope, '--state-done')))).toBeLessThan(110);
    if (scope.includes('blueprint')) expect(hue(parseColor(tokenValue(scope, '--primary')))).toBeLessThan(180);
  });
});

describe('Tailwind text utilities — a signal name is its text shade (PAN-8430 D-1)', () => {
  it('maps text-*, also under the pointer, and leaves fills and *-foreground alone', async () => {
    const classes = ['text-success', 'hover:text-destructive', 'group-hover:text-primary', 'text-activity', 'bg-success', 'border-primary', 'text-primary-foreground'];
    const { root } = await postcss([tailwind({ ...config, safelist: [], content: [{ raw: classes.join(' ') }] })]).process('@tailwind utilities', { from: undefined });
    const colors: Record<string, string> = {};
    root.walkDecls(/color$/, (decl) => { colors[(decl.parent as Rule).selector.replaceAll('\\', '')] = decl.value; });
    expect(colors).toEqual({
      '.text-success': 'var(--success-foreground)',
      '.hover:text-destructive:hover': 'var(--destructive-foreground)',
      '.group:hover .group-hover:text-primary': 'var(--primary-ink, var(--primary))',
      '.text-activity': 'var(--state-live-foreground)',
      '.bg-success': 'var(--success)',
      '.border-primary': 'var(--primary)',
      '.text-primary-foreground': 'var(--primary-foreground)',
    });
  });
});
