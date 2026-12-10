/**
 * Keep Mermaid diagram text as a `.mmd` source (PAN-6400, WI-4, D5). The
 * dashboard renders the text; nothing is drawn here.
 */
import { attr, hasClass, type HtmlElement, type HtmlNode, pageTitleOf, rawText, walk } from './html.js';
import type { ExtractedDiagram, ExtractedElement } from './types.js';

function isMermaidElement(el: HtmlElement): boolean {
  if ((el.tagName === 'pre' || el.tagName === 'div') && hasClass(el, 'mermaid')) return true;
  return el.tagName === 'code' && (attr(el, 'class') ?? '').includes('language-mermaid');
}

/** The text with leading and trailing blank lines removed, inner indentation kept, and one trailing newline. */
function mermaidText(el: HtmlElement): string {
  const lines = rawText(el).split('\n');
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return `${lines.join('\n')}\n`;
}

/**
 * One candidate element: the Mermaid text of a pre.mermaid, div.mermaid or
 * code.language-mermaid, or null. An element inside another matched element
 * is not taken twice, and a block Mermaid already rendered (it holds an <svg>)
 * is left to the svg extractor.
 */
export function extractMermaidElement(el: HtmlElement, ancestors: HtmlElement[], n: number): ExtractedElement {
  if (!isMermaidElement(el)) return null;
  if (ancestors.some(isMermaidElement)) return null;
  let rendered = false;
  walk(el, (child) => {
    if (child.tagName === 'svg') rendered = true;
  });
  if (rendered) return null;
  const content = mermaidText(el);
  if (content.trim() === '') return null;
  const pageTitle = pageTitleOf(el, ancestors);
  return {
    diagram: {
      method: 'source',
      ext: 'mmd',
      title: pageTitle ?? `Mermaid ${n}`,
      ...(pageTitle === null ? { fallbackTitle: true } : {}),
      content,
    },
  };
}

/** Every Mermaid block of the page, in document order. */
export function extractMermaid(root: HtmlNode): { diagrams: ExtractedDiagram[] } {
  const diagrams: ExtractedDiagram[] = [];
  walk(root, (el, ancestors) => {
    const result = extractMermaidElement(el, ancestors, diagrams.length + 1);
    if (result !== null && 'diagram' in result) diagrams.push(result.diagram);
  });
  return { diagrams };
}
