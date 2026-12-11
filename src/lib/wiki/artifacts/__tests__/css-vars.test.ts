import { describe, expect, it } from 'vitest';

import { collectCssVariables, inlineStyle, resolveCssVars } from '../css-vars.js';

describe('collectCssVariables', () => {
  it('collects variables from :root, html and body', () => {
    const vars = collectCssVariables([
      ':root { --accent: #ff0000; --gap: 4px }',
      'html, .x { --bg: #fafafa; }',
      'body{--ink:#111}',
      '.card { --not-root: blue; }',
      ':root.dark { --accent2: black }',
    ]);
    expect(Object.fromEntries(vars)).toEqual({ '--accent': '#ff0000', '--gap': '4px', '--bg': '#fafafa', '--ink': '#111' });
  });

  it('ignores a dark color-scheme block', () => {
    const vars = collectCssVariables([
      '@media (prefers-color-scheme: dark) { :root { --accent: #000; --dark-only: 1 } }\n:root { --accent: #f00 }',
      '@media (min-width: 600px) { :root { --wide: 2 } }',
    ]);
    expect(Object.fromEntries(vars)).toEqual({ '--accent': '#f00', '--wide': '2' });
  });

  it('the first definition wins', () => {
    const vars = collectCssVariables([':root { --a: one; }', '/* --a: comment */ :root { --a: two; }']);
    expect(vars.get('--a')).toBe('one');
  });

  it('skips comments and a leading at-statement', () => {
    const vars = collectCssVariables(['@import url("x.css"); /* :root { --c: 0 } */ :root { --b: 2 !important; }']);
    expect(Object.fromEntries(vars)).toEqual({ '--b': '2' });
  });
});

describe('resolveCssVars', () => {
  const vars = new Map([
    ['--accent', '#ff0000'],
    ['--brand', 'var(--accent)'],
  ]);

  it('resolves a variable, a fallback and a nested variable', () => {
    expect(resolveCssVars('var(--accent)', vars)).toBe('#ff0000');
    expect(resolveCssVars('var(--missing, rgb(1, 2, 3))', vars)).toBe('rgb(1, 2, 3)');
    expect(resolveCssVars('var(--brand)', vars)).toBe('#ff0000');
    expect(resolveCssVars('var(--missing, var(--brand))', vars)).toBe('#ff0000');
    expect(resolveCssVars('1px solid var(--accent)', vars)).toBe('1px solid #ff0000');
    expect(resolveCssVars('#123456', vars)).toBe('#123456');
  });

  it('an unknown variable with no fallback becomes currentColor', () => {
    expect(resolveCssVars('var(--nothing)', vars)).toBe('currentColor');
  });

  it('stops after five passes on a variable cycle', () => {
    const cyclic = new Map([
      ['--a', 'var(--b)'],
      ['--b', 'var(--a)'],
    ]);
    expect(resolveCssVars('var(--a)', cyclic)).toMatch(/^var\(--[ab]\)$/);
  });
});

describe('inlineStyle', () => {
  it('inlineStyle parses width and background', () => {
    const style = inlineStyle('Width: 42%; background: var(--accent) ;flex:1 1 0;;');
    expect(Object.fromEntries(style)).toEqual({ width: '42%', background: 'var(--accent)', flex: '1 1 0' });
    expect(inlineStyle(undefined).size).toBe(0);
  });
});
