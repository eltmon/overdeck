/**
 * Copy inline SVG diagrams out of an artifact page (PAN-6400, WI-3, FR-3).
 * The copy is cleaned while it is serialized: no <script>, no on* attribute,
 * no javascript: link, CSS variables resolved to literal values, and the
 * markup written as well-formed XML so the file loads through <img>.
 */
import { resolveCssVars } from './css-vars.js';
import { attr, type HtmlElement, type HtmlNode, type HtmlTextNode, isElement, pageTitleOf, walk } from './html.js';
import type { ExtractedDiagram, ExtractedElement, Unsupported } from './types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const ICON_MAX = 48;
const BACKGROUND_VARS = ['--bg', '--background', '--surface'];
const NUMBER = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/;

/** A plain number with an optional px unit; '100%' and 'auto' are not numeric. */
function numericSize(value: string | undefined): number | undefined {
  const m = value === undefined ? null : NUMBER.exec(value);
  return m ? Number(m[1]) : undefined;
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function attrName(a: HtmlElement['attrs'][number]): string {
  return a.prefix ? `${a.prefix}:${a.name}` : a.name;
}

function isJavascriptUrl(value: string): boolean {
  // Browsers drop whitespace and control characters inside a URL scheme.
  let compact = '';
  for (const ch of value) if (ch.charCodeAt(0) > 0x20) compact += ch;
  return compact.toLowerCase().startsWith('javascript:');
}

function countDescendants(el: HtmlElement): number {
  let n = 0;
  walk(el, () => {
    n++;
  });
  return n;
}

interface XmlContext {
  vars: Map<string, string>;
  /** Namespace prefixes declared on the root besides xml, xmlns and xlink. */
  declared: Set<string>;
  usesXlink: boolean;
}

function prefixOf(name: string): string | undefined {
  const colon = name.indexOf(':');
  return colon > 0 ? name.slice(0, colon) : undefined;
}

function isKnownPrefix(prefix: string | undefined, ctx: XmlContext): boolean {
  return prefix === undefined || prefix === 'xml' || prefix === 'xmlns' || prefix === 'xlink' || ctx.declared.has(prefix);
}

/** Cleaned attributes of a non-root element, serialized. */
function serializeAttrs(el: HtmlElement, ctx: XmlContext, skip: (name: string) => boolean): string {
  let out = '';
  for (const a of el.attrs) {
    const name = attrName(a);
    if (skip(name)) continue;
    if (name.toLowerCase().startsWith('on')) continue;
    if ((name === 'href' || name === 'xlink:href') && isJavascriptUrl(a.value)) continue;
    if (!isKnownPrefix(prefixOf(name), ctx)) continue;
    if (a.prefix === 'xlink' || a.namespace === XLINK_NS) ctx.usesXlink = true;
    out += ` ${name}="${escapeAttr(resolveCssVars(a.value, ctx.vars))}"`;
  }
  return out;
}

function serializeChildren(el: HtmlElement, ctx: XmlContext, skipTitle: boolean): string {
  let out = '';
  for (const child of el.childNodes as HtmlNode[]) {
    if (child.nodeName === '#text') {
      const text = (child as HtmlTextNode).value;
      out += escapeText(el.tagName === 'style' ? resolveCssVars(text, ctx.vars) : text);
    } else if (isElement(child)) {
      if (skipTitle && child.tagName === 'title') continue;
      out += serializeElement(child, el.namespaceURI, ctx);
    }
  }
  return out;
}

function serializeElement(el: HtmlElement, parentNs: string, ctx: XmlContext): string {
  if (el.tagName === 'script') return '';
  if (!isKnownPrefix(prefixOf(el.tagName), ctx)) return '';
  const nsDecl = el.namespaceURI !== parentNs ? ` xmlns="${escapeAttr(el.namespaceURI)}"` : '';
  const attrs = serializeAttrs(el, ctx, (name) => name === 'xmlns' || (nsDecl !== '' && name.startsWith('xmlns:')));
  const children = serializeChildren(el, ctx, false);
  const open = `<${el.tagName}${nsDecl}${attrs}`;
  return children === '' ? `${open}/>` : `${open}>${children}</${el.tagName}>`;
}

function backgroundColour(vars: Map<string, string>): string {
  for (const name of BACKGROUND_VARS) {
    const value = vars.get(name);
    if (value !== undefined && value !== '') return resolveCssVars(value, vars);
  }
  return '#ffffff';
}

/** Serialize the root <svg> with xmlns, a viewBox when missing, and a <title> and background first. */
function serializeRoot(el: HtmlElement, title: string, viewBox: string | undefined, vars: Map<string, string>): string {
  const declared = new Set<string>();
  for (const a of el.attrs) {
    const name = attrName(a);
    if (name.startsWith('xmlns:') && name !== 'xmlns:xlink') declared.add(name.slice('xmlns:'.length));
  }
  const ctx: XmlContext = { vars, declared, usesXlink: false };
  const attrs = serializeAttrs(el, ctx, (name) => name === 'xmlns' || name === 'xmlns:xlink');
  const children = serializeChildren(el, ctx, true);
  const xlink = ctx.usesXlink ? ` xmlns:xlink="${XLINK_NS}"` : '';
  const vb = viewBox === undefined ? '' : ` viewBox="${viewBox}"`;
  const head = `<title>${escapeText(title)}</title><rect width="100%" height="100%" fill="${escapeAttr(backgroundColour(vars))}"/>`;
  return `<svg xmlns="${SVG_NS}"${xlink}${attrs}${vb}>${head}${children}</svg>`;
}

/**
 * One candidate <svg>: null when it is nested in another svg, an icon or
 * hidden; an unsupported report when it has no size; else the cleaned copy.
 * `n` is the 1-based diagram number for the fallback title. A fallback
 * title ('Diagram <n>') names the manifest entry only: the file's <title>
 * then says 'Diagram', so the file, and its hash, do not depend on position.
 */
export function extractSvgElement(
  el: HtmlElement,
  ancestors: HtmlElement[],
  vars: Map<string, string>,
  n: number,
): ExtractedElement {
  if (el.tagName !== 'svg' || el.namespaceURI !== SVG_NS) return null;
  if (ancestors.some((a) => a.tagName === 'svg')) return null;
  if (attr(el, 'aria-hidden') === 'true') return null;

  const widthAttr = attr(el, 'width');
  const heightAttr = attr(el, 'height');
  const width = numericSize(widthAttr);
  const height = numericSize(heightAttr);
  const viewBox = attr(el, 'viewBox');
  if (width !== undefined && height !== undefined && width <= ICON_MAX && height <= ICON_MAX) return null;
  if (widthAttr === undefined && heightAttr === undefined && viewBox === undefined && countDescendants(el) < 3) return null;

  const pageTitle = pageTitleOf(el, ancestors);
  const title = pageTitle ?? `Diagram ${n}`;
  let addedViewBox: string | undefined;
  if (viewBox === undefined) {
    if (width === undefined || height === undefined) {
      return { unsupported: { kind: 'svg', reason: 'no size', hint: `svg ${n}: "${title}"` } };
    }
    addedViewBox = `0 0 ${width} ${height}`;
  }

  return {
    diagram: {
      method: 'copied',
      ext: 'svg',
      title,
      ...(pageTitle === null ? { fallbackTitle: true } : {}),
      content: `${serializeRoot(el, pageTitle ?? 'Diagram', addedViewBox, vars)}\n`,
    },
  };
}

/** Every top-level inline SVG diagram of the page, in document order. */
export function extractSvgs(
  root: HtmlNode,
  vars: Map<string, string>,
): { diagrams: ExtractedDiagram[]; unsupported: Unsupported[] } {
  const diagrams: ExtractedDiagram[] = [];
  const unsupported: Unsupported[] = [];
  walk(root, (el, ancestors) => {
    const result = extractSvgElement(el, ancestors, vars, diagrams.length + unsupported.length + 1);
    if (result === null) return;
    if ('diagram' in result) diagrams.push(result.diagram);
    else unsupported.push(result.unsupported);
  });
  return { diagrams, unsupported };
}
