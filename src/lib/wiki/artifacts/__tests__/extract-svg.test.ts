import { describe, expect, it } from 'vitest';

import { collectCssVariables } from '../css-vars.js';
import { extractSvgs } from '../extract-svg.js';
import { parseHtml, styleTexts, walk } from '../html.js';

function run(html: string) {
  const root = parseHtml(html);
  return extractSvgs(root, collectCssVariables(styleTexts(root)));
}

/** Tags balance, no HTML-only entity, no raw '<' inside an attribute value. */
function expectWellFormedXml(xml: string): void {
  expect(xml).not.toContain('&nbsp;');
  const stack: string[] = [];
  const tag = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(xml)) !== null) {
    expect(xml.slice(consumed, m.index)).not.toMatch(/[<>]/);
    consumed = m.index + m[0].length;
    if (m[1] === '/') expect(stack.pop()).toBe(m[2]);
    else if (m[4] !== '/') stack.push(m[2]);
  }
  expect(xml.slice(consumed).trim()).toBe('');
  expect(stack).toEqual([]);
}

const PAGE_STYLE = '<style>:root { --accent: #ff0000; --bg: var(--paper); --paper: #fafafa; }</style>';

describe('extractSvgs', () => {
  it('copies an inline svg and resolves a css variable in a fill', () => {
    const { diagrams } = run(
      `${PAGE_STYLE}<h2>Flow</h2><svg width="200" height="100"><rect fill="var(--accent)" width="10" height="10"/><style>.a { stroke: var(--accent); }</style></svg>`,
    );
    expect(diagrams).toHaveLength(1);
    expect(diagrams[0].method).toBe('copied');
    expect(diagrams[0].ext).toBe('svg');
    expect(diagrams[0].title).toBe('Flow');
    expect(diagrams[0].content).toContain('fill="#ff0000"');
    expect(diagrams[0].content).toContain('stroke: #ff0000;');
    expect(diagrams[0].content).not.toContain('var(');
  });

  it('strips script elements and on* attributes', () => {
    const { diagrams } = run(
      '<svg width="200" height="100" onload="x()"><script>alert(1)</script><g onclick="y()"><a href=" JavaScript:z()"><text>t</text></a><a xlink:href="#ok"><circle r="2"/></a></g></svg>',
    );
    const svg = diagrams[0].content;
    expect(svg).not.toContain('<script');
    expect(svg).not.toMatch(/\son\w+=/);
    expect(svg).not.toMatch(/javascript:/i);
    expect(svg).toContain('xlink:href="#ok"');
    expect(svg).toContain(`xmlns:xlink="http://www.w3.org/1999/xlink"`);
  });

  it('adds xmlns, a viewBox from width and height, a title and a background', () => {
    const { diagrams } = run(`${PAGE_STYLE}<svg width="200px" height="100"><title>Old</title><circle r="5"/></svg>`);
    expect(diagrams[0].content).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="200px" height="100" viewBox="0 0 200 100"><title>Old</title><rect width="100%" height="100%" fill="#fafafa"/><circle r="5"/></svg>\n',
    );
  });

  it('a fallback title names the entry but never enters the file', () => {
    const { diagrams } = run('<svg width="200" height="100"><circle r="5"/></svg><svg width="200" height="100"><circle r="5"/></svg>');
    expect(diagrams.map((d) => [d.title, d.fallbackTitle])).toEqual([
      ['Diagram 1', true],
      ['Diagram 2', true],
    ]);
    expect(diagrams[0].content).toContain('<title>Diagram</title>');
    expect(diagrams[1].content).toBe(diagrams[0].content);
  });

  it('keeps an existing viewBox and defaults the background to white', () => {
    const { diagrams } = run('<svg viewBox="0 0 10 10" width="100%"><circle r="5"/></svg>');
    expect(diagrams[0].content).toContain('viewBox="0 0 10 10"');
    expect(diagrams[0].content.match(/viewBox=/g)).toHaveLength(1);
    expect(diagrams[0].content).toContain('fill="#ffffff"');
  });

  it("takes the title from the figure's figcaption", () => {
    const { diagrams } = run('<figure><svg width="300" height="200"><circle r="5"/></svg><figcaption>Sources by type</figcaption></figure>');
    expect(diagrams[0].title).toBe('Sources by type');
    expect(diagrams[0].content).toContain('<title>Sources by type</title>');
  });

  it('skips an icon-sized svg and an aria-hidden svg', () => {
    const { diagrams, unsupported } = run(
      '<svg width="24" height="24"><path d="M0 0"/><path d="M1 1"/><path d="M2 2"/></svg><svg aria-hidden="true" width="400" height="400"><circle r="5"/></svg><svg><path d="M0 0"/></svg>',
    );
    expect(diagrams).toEqual([]);
    expect(unsupported).toEqual([]);
  });

  it('reports an svg with no size as unsupported', () => {
    const { diagrams, unsupported } = run(
      '<svg width="100%"><g><circle r="1"/><circle r="2"/></g></svg><svg><g><circle r="1"/><circle r="2"/></g></svg>',
    );
    expect(diagrams).toEqual([]);
    expect(unsupported).toEqual([
      { kind: 'svg', reason: 'no size', hint: 'svg 1: "Diagram 1"' },
      { kind: 'svg', reason: 'no size', hint: 'svg 2: "Diagram 2"' },
    ]);
  });

  it('does not treat a nested svg as a second diagram', () => {
    const { diagrams } = run('<svg width="400" height="300"><svg x="10" width="100" height="100"><circle r="5"/></svg></svg>');
    expect(diagrams).toHaveLength(1);
  });

  it('the output parses as XML with one root', () => {
    const { diagrams } = run(
      '<svg width="400" height="300"><text a="x&nbsp;y &amp; <z>">a&nbsp;b &lt; c &amp; d</text><!-- note --><foreignObject width="10" height="10"><div>hi<br>there</div></foreignObject><image href="x.png"/></svg>',
    );
    const xml = diagrams[0].content;
    expectWellFormedXml(xml);
    expect(xml).toContain('<div xmlns="http://www.w3.org/1999/xhtml">hi<br/>there</div>');
    expect(xml).toContain('a="x y &amp; &lt;z&gt;"');

    let topLevel = 0;
    walk(parseHtml(xml), (el, ancestors) => {
      if (el.tagName === 'svg' && !ancestors.some((a) => a.tagName === 'svg')) topLevel++;
    });
    expect(topLevel).toBe(1);
  });

  it('drops attributes and elements with an undeclared namespace prefix', () => {
    const { diagrams } = run(
      '<svg xmlns:ink="urn:ink" width="400" height="300" sodi:docname="x" ink:label="kept"><sodi:namedview/><circle r="5"/></svg>',
    );
    const xml = diagrams[0].content;
    expect(xml).toContain('xmlns:ink="urn:ink"');
    expect(xml).toContain('ink:label="kept"');
    expect(xml).not.toContain('sodi:');
  });
});
