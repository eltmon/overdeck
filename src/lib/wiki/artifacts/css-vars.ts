/**
 * CSS custom properties for diagram extraction (PAN-6400, FR-3): collect the
 * light-theme variables a page defines on :root, html or body, and resolve
 * var(...) references to literal values so a copied SVG renders on its own.
 */

const ROOT_SELECTORS = new Set([':root', 'html', 'body']);
const DARK_SCHEME = /prefers-color-scheme\s*:\s*dark/i;
const MAX_PASSES = 5;

/** Index of the '}' that closes the '{' at `open`, or -1. */
function matchingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function collectFromBlock(text: string, vars: Map<string, string>): void {
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf('{', pos);
    if (open === -1) return;
    const close = matchingBrace(text, open);
    if (close === -1) return;
    const segment = text.slice(pos, open);
    const prelude = segment.slice(segment.lastIndexOf(';') + 1).trim();
    const body = text.slice(open + 1, close);
    pos = close + 1;

    if (prelude.startsWith('@')) {
      if (/^@media\b/i.test(prelude) && DARK_SCHEME.test(prelude)) continue;
      collectFromBlock(body, vars);
      continue;
    }
    const selectors = prelude.split(',').map((s) => s.trim());
    if (!selectors.some((s) => ROOT_SELECTORS.has(s))) continue;
    for (const declaration of body.split(';')) {
      const colon = declaration.indexOf(':');
      if (colon === -1) continue;
      const name = declaration.slice(0, colon).trim();
      if (!/^--[A-Za-z0-9_-]+$/.test(name)) continue;
      const value = declaration
        .slice(colon + 1)
        .replace(/!important\s*$/i, '')
        .trim();
      if (!vars.has(name)) vars.set(name, value);
    }
  }
}

/**
 * Variables declared on :root, html or body (as a whole selector), outside any
 * dark color-scheme @media block. The first definition of a name wins.
 */
export function collectCssVariables(styles: string[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (const style of styles) {
    collectFromBlock(style.replace(/\/\*[\s\S]*?\*\//g, ''), vars);
  }
  return vars;
}

/** Index of the ')' that closes the '(' at `open`, or -1. */
function matchingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Replace every var(...) once, left to right. */
function resolveOnce(value: string, vars: Map<string, string>): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const start = value.indexOf('var(', pos);
    if (start === -1) return out + value.slice(pos);
    const open = start + 3;
    const close = matchingParen(value, open);
    if (close === -1) return out + value.slice(pos);
    const inner = value.slice(open + 1, close);
    let depth = 0;
    let comma = -1;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '(') depth++;
      else if (inner[i] === ')') depth--;
      else if (inner[i] === ',' && depth === 0) {
        comma = i;
        break;
      }
    }
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? undefined : inner.slice(comma + 1).trim();
    out += value.slice(pos, start) + (vars.get(name) ?? fallback ?? 'currentColor');
    pos = close + 1;
  }
}

/**
 * Replace each var(--name) or var(--name, fallback) with the variable's
 * value, else the fallback, else currentColor. Repeats up to 5 times for
 * variables that reference variables.
 */
export function resolveCssVars(value: string, vars: Map<string, string>): string {
  let current = value;
  for (let pass = 0; pass < MAX_PASSES && current.includes('var('); pass++) {
    current = resolveOnce(current, vars);
  }
  return current;
}

/** An inline style attribute as property → value, property names lower-cased. */
export function inlineStyle(style: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (style === undefined) return out;
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon === -1) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    if (property && value) out.set(property, value);
  }
  return out;
}
