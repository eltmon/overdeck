import { describe, expect, it } from 'vitest';

import { attr, elementTitle, hasClass, type HtmlElement, parseHtml, styleTexts, textOf, walk } from '../html.js';

function find(html: string, predicate: (el: HtmlElement) => boolean): { el: HtmlElement; ancestors: HtmlElement[] } {
  let found: { el: HtmlElement; ancestors: HtmlElement[] } | undefined;
  walk(parseHtml(html), (el, ancestors) => {
    if (found === undefined && predicate(el)) found = { el, ancestors: [...ancestors] };
  });
  if (found === undefined) throw new Error('element not found');
  return found;
}

const isSvg = (el: HtmlElement) => el.tagName === 'svg';

describe('html helpers', () => {
  it('walk visits elements in document order with their ancestors', () => {
    const root = parseHtml('<div id="a"><p id="b"><span id="c"></span></p></div><section id="d"></section>');
    const seen: string[] = [];
    walk(root, (el, ancestors) => {
      const id = attr(el, 'id');
      if (id !== undefined) seen.push(`${id}<${ancestors.map((a) => attr(a, 'id') ?? a.tagName).join('/')}`);
    });
    expect(seen).toEqual(['a<html/body', 'b<html/body/a', 'c<html/body/a/b', 'd<html/body']);
  });

  it('attr reads plain and prefixed attributes; hasClass splits the class list', () => {
    const { el } = find('<svg><a xlink:href="#x" class="one two"></a></svg>', (e) => e.tagName === 'a');
    expect(attr(el, 'xlink:href')).toBe('#x');
    expect(attr(el, 'missing')).toBeUndefined();
    expect(hasClass(el, 'two')).toBe(true);
    expect(hasClass(el, 'tw')).toBe(false);
  });

  it('textOf collapses whitespace', () => {
    const { el } = find('<p>  one\n\n  <b>two</b>\tthree  </p>', (e) => e.tagName === 'p');
    expect(textOf(el)).toBe('one two three');
  });

  it('styleTexts returns every style element in order', () => {
    const root = parseHtml('<style>:root{--a:1}</style><svg><style>.x{fill:red}</style></svg>');
    expect(styleTexts(root)).toEqual([':root{--a:1}', '.x{fill:red}']);
  });

  it('elementTitle prefers title, then aria-label, then figcaption, then the preceding heading, then the fallback', () => {
    const all =
      '<h2>Heading</h2><figure><figcaption>Caption</figcaption><svg aria-label="Label"><title>Own</title></svg></figure>';
    let hit = find(all, isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 1')).toBe('Own');

    hit = find(all.replace('<title>Own</title>', ''), isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 1')).toBe('Label');

    hit = find(all.replace('<title>Own</title>', '').replace(' aria-label="Label"', ''), isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 1')).toBe('Caption');

    hit = find('<h2>Heading</h2><div><p>text</p><svg></svg></div>', isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 1')).toBe('Heading');

    hit = find('<h2>Far</h2><section><h3>Near</h3><div><svg></svg></div></section>', isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 1')).toBe('Near');

    hit = find('<header><h1>Report</h1></header><section class="card"><div class="head"><h2>Card one</h2></div><svg></svg></section>', isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 1')).toBe('Card one');

    hit = find('<div><svg></svg></div><h2>After</h2>', isSvg);
    expect(elementTitle(hit.el, hit.ancestors, 'Diagram 3')).toBe('Diagram 3');
  });

  it('elementTitle reads the figcaption of a figure that is the element itself', () => {
    const hit = find('<figure role="img"><figcaption>Sources by type</figcaption></figure>', (e) => e.tagName === 'figure');
    expect(elementTitle(hit.el, hit.ancestors, 'Chart 1')).toBe('Sources by type');
  });
});
