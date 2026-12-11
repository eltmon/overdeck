import { describe, expect, it } from 'vitest';

import { collectCssVariables } from '../css-vars.js';
import { type BarChartData, CHART_PALETTE, extractCharts, renderBarChartSvg } from '../extract-charts.js';
import { parseHtml, styleTexts } from '../html.js';

function run(html: string) {
  const root = parseHtml(html);
  return extractCharts(root, collectCssVariables(styleTexts(root)));
}

/** The segment rectangles: the ones carrying a <title> tooltip. */
function segmentRects(svg: string): { width: number; fill: string; tip: string }[] {
  return [...svg.matchAll(/<rect x="[^"]+" y="[^"]+" width="([^"]+)" height="28" fill="([^"]+)"><title>([^<]*)<\/title><\/rect>/g)].map(
    (m) => ({ width: Number(m[1]), fill: m[2], tip: m[3] }),
  );
}

const TWO_ROWS = `
<style>:root { --a: #123456; }</style>
<figure role="img" aria-label="Sources by type">
  <div class="label">Week 1</div>
  <div class="track"><span class="seg" style="width: 25%; background: var(--a)" title="Docs"></span><span class="seg" style="width:75%">Code</span></div>
  <div class="label">Week 2</div>
  <div class="track"><span class="seg" style="width: 60%" aria-label="Docs"></span><span class="seg" style="width: 40%; background-color: #00ff00">Code</span></div>
</figure>`;

describe('extractCharts', () => {
  it('rebuilds a two-row chart with percent widths', () => {
    const { diagrams, unsupported } = run(TWO_ROWS);
    expect(unsupported).toEqual([]);
    expect(diagrams).toHaveLength(1);
    const [chart] = diagrams;
    expect(chart.method).toBe('rebuilt');
    expect(chart.ext).toBe('svg');
    expect(chart.title).toBe('Sources by type');
    expect(chart.data).toEqual({
      title: 'Sources by type',
      unit: 'percent',
      rows: [
        {
          label: 'Week 1',
          segments: [
            { label: 'Docs', value: 25, color: '#123456' },
            { label: 'Code', value: 75, color: CHART_PALETTE[1] },
          ],
        },
        {
          label: 'Week 2',
          segments: [
            { label: 'Docs', value: 60, color: CHART_PALETTE[0] },
            { label: 'Code', value: 40, color: '#00ff00' },
          ],
        },
      ],
    });
    const rects = segmentRects(chart.content);
    expect(rects.map((r) => r.width)).toEqual([110, 330, 264, 176]);
    expect(rects[0].tip).toBe('Docs: 25%');
    expect(chart.content).toContain('viewBox="0 0 640 104"');
  });

  it('scales flex segments to 100', () => {
    const { diagrams } = run(
      '<figure role="img"><figcaption>Split</figcaption><div class="track" aria-label="Only"><i class="seg" style="flex: 1 1 0"></i><i class="seg" style="flex-grow: 3"></i></div></figure>',
    );
    const data = diagrams[0].data as BarChartData;
    expect(data.title).toBe('Split');
    expect(data.rows[0].label).toBe('Only');
    expect(data.rows[0].segments.map((s) => s.value)).toEqual([25, 75]);
  });

  it('rounds values to two places and labels unnamed rows', () => {
    const { diagrams } = run(
      '<figure role="img"><div class="track"><i class="seg" style="flex:1"></i><i class="seg" style="flex:2"></i></div></figure>',
    );
    const data = diagrams[0].data as BarChartData;
    expect(diagrams[0].title).toBe('Chart 1');
    expect(diagrams[0].fallbackTitle).toBe(true);
    expect(data.title).toBe('');
    expect(diagrams[0].content).toContain('<title>Chart</title>');
    expect(diagrams[0].content).not.toContain('Chart 1');
    expect(diagrams[0].content).not.toContain('font-weight="bold"');
    expect(data.rows[0].label).toBe('Row 1');
    expect(data.rows[0].segments.map((s) => s.value)).toEqual([33.33, 66.67]);
  });

  it('uses inline background colours and falls back to the palette', () => {
    const { diagrams } = run(TWO_ROWS);
    expect(segmentRects(diagrams[0].content).map((r) => r.fill)).toEqual(['#123456', CHART_PALETTE[1], CHART_PALETTE[0], '#00ff00']);
  });

  it('reports a figure with a segment that has no size', () => {
    const { diagrams, unsupported } = run(
      '<figure role="img" aria-label="Broken"><div class="track"><i class="seg" style="width: 40%"></i><i class="seg" style="width: auto"></i></div></figure>',
    );
    expect(diagrams).toEqual([]);
    expect(unsupported).toEqual([{ kind: 'figure', reason: 'segment with no numeric size', hint: 'figure 1: "Broken"' }]);
  });

  it('reports a role=img figure that is not a chart', () => {
    const { unsupported } = run('<figure role="img"><figcaption>Photo</figcaption><canvas></canvas></figure>');
    expect(unsupported).toEqual([
      { kind: 'figure', reason: 'figure is not a track-and-segment chart', hint: 'figure 1: "Photo"' },
    ]);
  });

  it('leaves a role=img figure that only wraps an svg to the svg extractor', () => {
    expect(run('<figure role="img"><svg width="300" height="200"><circle r="4"/></svg></figure>')).toEqual({
      diagrams: [],
      unsupported: [],
    });
  });

  it('escapes labels in the drawing', () => {
    const svg = renderBarChartSvg({
      title: 'R&D <costs>',
      unit: 'percent',
      rows: [{ label: 'A & B', segments: [{ label: '"x"', value: 100, color: '#000' }] }],
    });
    expect(svg).toContain('R&amp;D &lt;costs&gt;');
    expect(svg).toContain('A &amp; B');
    expect(svg).toContain('&quot;x&quot;: 100%');
    expect(svg).not.toMatch(/&(?!amp;|lt;|gt;|quot;)/);
  });

  it('renderBarChartSvg is deterministic', () => {
    const data = run(TWO_ROWS).diagrams[0].data as BarChartData;
    expect(renderBarChartSvg(data)).toBe(renderBarChartSvg(structuredClone(data)));
  });
});
