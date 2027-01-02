// PAN-8555 — Tailwind cannot put an opacity on a plain var(). A line color that made no CSS took
// Tailwind's light grey, which is almost white on a dark card.

import { describe, expect, it } from 'vitest';
import postcss from 'postcss';
import type { Rule } from 'postcss';
import tailwind from 'tailwindcss';
import config from '../../tailwind.config.js';

/** Class name to the color it draws; a class without CSS is missing. */
async function colorsOf(classes: string[]): Promise<Record<string, string>> {
  const { root } = await postcss([tailwind({ ...config, safelist: [], content: [{ raw: classes.join(' ') }] })])
    .process('@tailwind utilities', { from: undefined });
  const colors: Record<string, string> = {};
  root.walkDecls(/color$/, (decl) => {
    const name = (decl.parent as Rule).selector.replaceAll('\\', '').slice(1).replace(/ > .*$/, '');
    colors[name] = decl.value;
  });
  return colors;
}

const NAMES = Object.entries(config.theme.extend.colors).flatMap(([name, value]) => (
  typeof value === 'string' ? [name] : Object.keys(value).map((shade) => (shade === 'DEFAULT' ? name : `${name}-${shade}`))
));
const PREFIXES = ['border', 'border-t', 'border-b', 'divide', 'outline'];

describe('Tailwind line colors (PAN-8555)', () => {
  it('draws every border, divider and outline color with an opacity, also /32 and /[0.08]', async () => {
    const classes = PREFIXES.flatMap((prefix) => NAMES.flatMap((name) => ['70', '32', '[0.08]'].map((step) => `${prefix}-${name}/${step}`)));
    const colors = await colorsOf(classes);
    expect(classes.filter((name) => !colors[name]?.startsWith('color-mix('))).toEqual([]);
  });

  it('fades the color of the theme toward transparent', async () => {
    expect(await colorsOf(['border-border/70', 'divide-border/50', 'outline-primary/40', 'border-warning/32'])).toEqual({
      'border-border/70': 'color-mix(in srgb, var(--border) calc(0.7 * 100%), transparent)',
      'divide-border/50': 'color-mix(in srgb, var(--border) calc(0.5 * 100%), transparent)',
      'outline-primary/40': 'color-mix(in srgb, var(--ring) calc(0.4 * 100%), transparent)',
      'border-warning/32': 'color-mix(in srgb, var(--warning) calc(0.32 * 100%), transparent)',
    });
  });

  it('keeps the plain var() without an opacity', async () => {
    expect(await colorsOf(['border-border', 'border-input', 'border-success-foreground', 'divide-border', 'outline-primary', 'outline-border'])).toEqual({
      'border-border': 'var(--border)',
      'border-input': 'var(--input)',
      'border-success-foreground': 'var(--success-foreground)',
      'divide-border': 'var(--border)',
      'outline-primary': 'var(--ring)',
      'outline-border': 'var(--border)',
    });
  });

  it('leaves text, fills and rings without a fade, as the contrast rules expect (PAN-8430)', async () => {
    expect(await colorsOf(['text-muted-foreground/70', 'bg-muted/30', 'ring-warning/50'])).toEqual({});
  });
});
