import { describe, expect, it } from 'vitest';
import { colorForFile, colorForKey, colorKeyFor, extensionOf, hueFor, legendFor, LEGEND_LIMIT, type ColorableFile } from '../core/colors.js';
import { DEFAULT_THEME, parseColor } from '../core/theme.js';

const theme = DEFAULT_THEME;
const muted = (parseColor(theme.mutedText) ?? []).slice(0, 3);

describe('extensionOf and hueFor', () => {
  it('takes the lowercase last segment of the basename', () => {
    expect(extensionOf('src/A.TS')).toBe('ts');
    expect(extensionOf('a.b/c')).toBe('');
    expect(extensionOf('x/archive.tar.gz')).toBe('gz');
    expect(extensionOf('Makefile')).toBe('');
  });

  it('gives a stable hue in 0..359', () => {
    expect(hueFor('ts')).toBe(hueFor('ts'));
    expect(hueFor('ts')).toBeGreaterThanOrEqual(0);
    expect(hueFor('ts')).toBeLessThan(360);
  });
});

describe('colorForFile', () => {
  it('gives two .ts files the same color, and the theme override when set', () => {
    const a = colorForFile({ path: 'a/x.ts' }, 'extension', undefined, theme);
    const b = colorForFile({ path: 'b/y.TS' }, 'extension', undefined, theme);
    expect(a).toEqual(b);
    expect(colorForFile({ path: 'a/x.md' }, 'extension', undefined, theme)).not.toEqual(a);
    const override = { ...theme, extensionColors: { ts: '#ff0000' } };
    expect(colorForFile({ path: 'a/x.ts' }, 'extension', undefined, override)).toEqual([1, 0, 0]);
  });

  it('colors by an attribute key, with the muted color for a missing value', () => {
    const attributes = { c1: { model: 'opus' }, c2: { model: 'opus' }, c3: { model: 'sonnet' }, c4: { other: 'x' } };
    const one = colorForFile({ path: 'a.ts', lastCommit: 'c1' }, 'model', attributes, theme);
    const two = colorForFile({ path: 'b.md', lastCommit: 'c2' }, 'model', attributes, theme);
    const three = colorForFile({ path: 'c.ts', lastCommit: 'c3' }, 'model', attributes, theme);
    expect(one).toEqual(two);
    expect(three).not.toEqual(one);
    expect(colorForFile({ path: 'd.ts', lastCommit: 'c4' }, 'model', attributes, theme)).toEqual(muted);
    expect(colorForFile({ path: 'e.ts' }, 'model', attributes, theme)).toEqual(muted);
  });

  it('treats prototype-named extensions and authors as ordinary keys', () => {
    expect(() => colorForFile({ path: 'a/x.constructor' }, 'extension', undefined, theme)).not.toThrow();
    expect(colorForFile({ path: 'a/x.__proto__' }, 'extension', undefined, theme)).toHaveLength(3);
    expect(() => colorForFile({ path: 'a.ts', lastAuthor: 'constructor' }, 'author', undefined, theme)).not.toThrow();
  });

  it('colorKeyFor looks up only own properties, never Object.prototype', () => {
    const attrs = { c1: { constructor: 'A' }, c2: {} };
    expect(colorKeyFor({ path: 'x.ts', lastCommit: 'c2' }, 'constructor', attrs)).toBeNull();
    expect(colorKeyFor({ path: 'x.ts', lastCommit: 'c1' }, 'constructor', attrs)).toBe('A');
    expect(colorKeyFor({ path: 'a.ts', lastCommit: '__proto__' }, 'model', attrs)).toBeNull();
    expect(colorForFile({ path: 'x.ts', lastCommit: 'c2' }, 'constructor', attrs, theme)).toEqual(colorForKey(null, 'constructor', theme));
  });

  it('colors by author', () => {
    expect(colorForFile({ path: 'a.ts', lastAuthor: 'Ada' }, 'author', undefined, theme)).toEqual(
      colorForFile({ path: 'b.md', lastAuthor: 'Ada' }, 'author', undefined, theme),
    );
    expect(colorForFile({ path: 'a.ts' }, 'author', undefined, theme)).toEqual(muted);
  });
});

describe('legendFor', () => {
  it('sorts entries by count, descending', () => {
    const files: ColorableFile[] = [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.md' }, { path: 'd.ts' }, { path: 'e.md' }, { path: 'f.json' }];
    expect(legendFor(files, 'extension', undefined, theme).map((e) => [e.label, e.count])).toEqual([
      ['.ts', 3],
      ['.md', 2],
      ['.json', 1],
    ]);
  });

  it('caps the list at 12 entries plus Other', () => {
    const files: ColorableFile[] = [];
    for (let i = 0; i < 20; i++) for (let n = 0; n <= i; n++) files.push({ path: `f${n}.e${i}` });
    const legend = legendFor(files, 'extension', undefined, theme);
    expect(legend).toHaveLength(LEGEND_LIMIT + 1);
    expect(legend[0]).toMatchObject({ label: '.e19', count: 20 });
    expect(legend[LEGEND_LIMIT]).toMatchObject({ label: 'Other', count: [1, 2, 3, 4, 5, 6, 7, 8].reduce((a, b) => a + b, 0) });
    expect(legend.every((e) => /^rgb\(\d+, \d+, \d+\)$/.test(e.color))).toBe(true);
  });
});
