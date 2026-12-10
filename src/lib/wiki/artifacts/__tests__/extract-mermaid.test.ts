import { describe, expect, it } from 'vitest';

import { extractMermaid } from '../extract-mermaid.js';
import { parseHtml } from '../html.js';

function run(html: string) {
  return extractMermaid(parseHtml(html)).diagrams;
}

describe('extractMermaid', () => {
  it('keeps mermaid text line breaks', () => {
    const [diagram] = run('<h2>Pipeline</h2><pre class="mermaid">\ngraph TD\n  A --> B\n  B --> C\n\n</pre>');
    expect(diagram.content).toBe('graph TD\n  A --> B\n  B --> C\n');
    expect(diagram.title).toBe('Pipeline');
  });

  it('decodes entities in the text', () => {
    const [diagram] = run('<div class="mermaid">graph LR\n  A --&gt; B</div>');
    expect(diagram.content).toBe('graph LR\n  A --> B\n');
  });

  it('finds pre.mermaid and code.language-mermaid once each', () => {
    const diagrams = run(
      '<pre class="mermaid"><code class="language-mermaid">graph TD\nA-->B</code></pre><pre><code class="language-mermaid">sequenceDiagram\nA->>B: hi</code></pre>',
    );
    expect(diagrams.map((d) => d.content)).toEqual(['graph TD\nA-->B\n', 'sequenceDiagram\nA->>B: hi\n']);
    expect(diagrams.map((d) => d.title)).toEqual(['Mermaid 1', 'Mermaid 2']);
  });

  it('every diagram is a source .mmd', () => {
    const diagrams = run('<pre class="mermaid">graph TD\nA-->B</pre><div class="mermaid">pie\n"a": 1</div>');
    expect(diagrams).toHaveLength(2);
    for (const d of diagrams) {
      expect(d.method).toBe('source');
      expect(d.ext).toBe('mmd');
    }
  });

  it('skips a block Mermaid already rendered and an empty block', () => {
    expect(run('<div class="mermaid"><svg width="300" height="200"><text>A</text></svg></div><pre class="mermaid">  \n</pre>')).toEqual([]);
  });
});
