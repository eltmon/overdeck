import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, parseColor, resolveTheme } from '../core/theme.js';

describe('resolveTheme', () => {
  const reader = (values: Record<string, string>) => (name: string) => values[name] ?? '';

  it('prefers options, then CSS variables, then defaults', () => {
    const css = reader({ '--tl-accent': ' #ff0000 ', '--tl-text': '#111111' });
    expect(resolveTheme({ accent: '#00ff00' }, css).accent).toBe('#00ff00');
    expect(resolveTheme(undefined, css).accent).toBe('#ff0000');
    expect(resolveTheme(undefined, css).text).toBe('#111111');
    expect(resolveTheme(undefined, reader({})).accent).toBe(DEFAULT_THEME.accent);
    expect(resolveTheme({}, reader({}))).toEqual(DEFAULT_THEME);
  });

  it('reads every token from its --tl-* variable', () => {
    const names: string[] = [];
    resolveTheme(undefined, (name) => {
      names.push(name);
      return '';
    });
    expect(names).toEqual([
      '--tl-background',
      '--tl-text',
      '--tl-muted-text',
      '--tl-accent',
      '--tl-edge',
      '--tl-directory',
      '--tl-font-family',
      '--tl-mono-font-family',
    ]);
  });

  it('merges extension color overrides', () => {
    expect(resolveTheme({ extensionColors: { ts: '#123456' } }, reader({})).extensionColors).toEqual({ ts: '#123456' });
  });
});

describe('parseColor', () => {
  it('parses hex and rgba colors into RGBA floats', () => {
    const accent = parseColor('#6366f1');
    expect(accent?.map((v) => Math.round(v * 255))).toEqual([99, 102, 241, 255]);
    const edge = parseColor('rgba(232,232,240,0.18)');
    expect(edge?.slice(0, 3).map((v) => Math.round(v * 255))).toEqual([232, 232, 240]);
    expect(edge?.[3]).toBeCloseTo(0.18, 9);
  });

  it('parses short hex, rgb() and space syntax, and rejects the rest', () => {
    expect(parseColor('#fff')).toEqual([1, 1, 1, 1]);
    expect(parseColor('rgb(255, 0, 0)')).toEqual([1, 0, 0, 1]);
    expect(parseColor('rgb(0 0 255 / 50%)')).toEqual([0, 0, 1, 0.5]);
    expect(parseColor('#12345')).toBeNull();
    expect(parseColor('red')).toBeNull();
    expect(parseColor('rgb(a, b, c)')).toBeNull();
  });
});
