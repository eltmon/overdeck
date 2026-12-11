/**
 * Thin helpers over parse5's default tree (PAN-6400, D12), shared by the
 * diagram extractors. Only the extraction modules import this file; lint
 * and the dashboard server never load parse5.
 */
import { type DefaultTreeAdapterTypes, parse, serializeOuter as parse5SerializeOuter } from 'parse5';

export type HtmlNode = DefaultTreeAdapterTypes.Node;
export type HtmlElement = DefaultTreeAdapterTypes.Element;
export type HtmlParentNode = DefaultTreeAdapterTypes.ParentNode;
export type HtmlTextNode = DefaultTreeAdapterTypes.TextNode;

const HEADING = /^h[1-6]$/;

/** True for an element node (not text, comment, document or doctype). */
export function isElement(node: HtmlNode): node is HtmlElement {
  return 'tagName' in node;
}

function childrenOf(node: HtmlNode): HtmlNode[] {
  return 'childNodes' in node ? (node.childNodes as HtmlNode[]) : [];
}

/** Parse a whole HTML document. */
export function parseHtml(html: string): HtmlNode {
  return parse(html);
}

/** Visit every element below `root` in document order, with its element ancestors (outermost first). */
export function walk(root: HtmlNode, visit: (el: HtmlElement, ancestors: HtmlElement[]) => void): void {
  const ancestors: HtmlElement[] = [];
  const visitChildren = (node: HtmlNode): void => {
    for (const child of childrenOf(node)) {
      if (!isElement(child)) continue;
      visit(child, ancestors);
      ancestors.push(child);
      visitChildren(child);
      ancestors.pop();
    }
  };
  visitChildren(root);
}

/** An attribute's value; a prefixed attribute matches its full name, such as 'xlink:href'. */
export function attr(el: HtmlElement, name: string): string | undefined {
  for (const a of el.attrs) {
    if (a.name === name || (a.prefix !== undefined && `${a.prefix}:${a.name}` === name)) return a.value;
  }
  return undefined;
}

export function hasClass(el: HtmlElement, name: string): boolean {
  const value = attr(el, 'class');
  if (value === undefined) return false;
  return value.split(/\s+/).includes(name);
}

/** The text of every text node below `node`, concatenated as is. */
export function rawText(node: HtmlNode): string {
  if (node.nodeName === '#text') return (node as HtmlTextNode).value;
  let out = '';
  for (const child of childrenOf(node)) out += rawText(child);
  return out;
}

/** Text content, whitespace collapsed, trimmed. */
export function textOf(node: HtmlNode): string {
  return rawText(node).replace(/\s+/g, ' ').trim();
}

export function serializeOuter(el: HtmlElement): string {
  return parse5SerializeOuter(el);
}

/** The text of every <style> element (HTML or SVG), in document order. */
export function styleTexts(root: HtmlNode): string[] {
  const out: string[] = [];
  walk(root, (el) => {
    if (el.tagName === 'style') out.push(rawText(el));
  });
  return out;
}

function nonEmpty(text: string | undefined): string | undefined {
  const trimmed = text?.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed : undefined;
}

/** The text of the last non-empty h1–h6 that is `el` or inside it, in document order. */
function lastHeadingIn(el: HtmlElement): string | undefined {
  let last: string | undefined;
  const consider = (node: HtmlElement): void => {
    if (!HEADING.test(node.tagName)) return;
    const text = nonEmpty(textOf(node));
    if (text !== undefined) last = text;
  };
  consider(el);
  walk(el, consider);
  return last;
}

/**
 * The nearest h1–h6 among the earlier siblings of `el`, including a heading
 * inside an earlier sibling (such as a card's `<div class="head"><h2>`).
 */
function precedingHeading(el: HtmlElement): string | undefined {
  const parent = el.parentNode;
  if (parent === null) return undefined;
  const siblings = parent.childNodes as HtmlNode[];
  for (let i = siblings.indexOf(el) - 1; i >= 0; i--) {
    const sibling = siblings[i];
    if (!isElement(sibling)) continue;
    const heading = lastHeadingIn(sibling);
    if (heading !== undefined) return heading;
  }
  return undefined;
}

/**
 * The title rule shared by all extractors (rule 2 of WI-3): the element's own
 * <title> child, its aria-label, the <figcaption> of the nearest <figure>
 * (the element itself or an ancestor), the nearest preceding heading among
 * the earlier siblings of the element and of each ancestor walking outward,
 * else `fallback`.
 */
export function elementTitle(el: HtmlElement, ancestors: HtmlElement[], fallback: string): string {
  return pageTitleOf(el, ancestors) ?? fallback;
}

/** The title the page gives the element (elementTitle's rule without the fallback), or null. */
export function pageTitleOf(el: HtmlElement, ancestors: HtmlElement[]): string | null {
  for (const child of el.childNodes as HtmlNode[]) {
    if (isElement(child) && child.tagName === 'title') {
      const text = nonEmpty(textOf(child));
      if (text !== undefined) return text;
    }
  }

  const label = nonEmpty(attr(el, 'aria-label'));
  if (label !== undefined) return label;

  const figure = el.tagName === 'figure' ? el : [...ancestors].reverse().find((a) => a.tagName === 'figure');
  if (figure !== undefined) {
    for (const child of figure.childNodes as HtmlNode[]) {
      if (isElement(child) && child.tagName === 'figcaption') {
        const text = nonEmpty(textOf(child));
        if (text !== undefined) return text;
      }
    }
  }

  const chain = [el, ...[...ancestors].reverse()];
  for (const node of chain) {
    const heading = precedingHeading(node);
    if (heading !== undefined) return heading;
  }
  return null;
}
