/**
 * Rebuild HTML/CSS bar charts as SVG (PAN-6400, WI-4, FR-4). One pattern is
 * supported: a <figure role="img"> holding elements with the class `track`
 * (one bar each) whose `seg` children are the bar's segments. The chart's
 * numbers are kept as JSON beside the drawing.
 */
import { inlineStyle, resolveCssVars } from './css-vars.js';
import { attr, hasClass, type HtmlElement, type HtmlNode, isElement, textOf, walk } from './html.js';
import type { ExtractedDiagram, ExtractedElement, Unsupported } from './types.js';

export const CHART_PALETTE = ['#4c78a8', '#f58518', '#54a24b', '#e45756', '#72b7b2', '#b279a2', '#ff9da6', '#9d755d'];

export interface BarSegment {
  label: string;
  value: number;
  color: string;
}

export interface BarRow {
  label: string;
  segments: BarSegment[];
}

export interface BarChartData {
  /** The chart's own title; '' when the page gives it none (the drawing then shows no heading). */
  title: string;
  unit: 'percent';
  rows: BarRow[];
}

const WIDTH = 640;
const LABEL_X = 160;
const BAR_X = 170;
const BAR_WIDTH = 440;
const ROW_HEIGHT = 28;
const ROW_GAP = 12;
const TOP = 24;
const MIN_LABELLED = 40;
const NUMBER = /^-?\d+(?:\.\d+)?$/;

/** At most 2 decimals, no trailing zeros. */
function fmt(n: number): string {
  return String(Math.round(n * 100) / 100);
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function elementChildren(el: HtmlElement): HtmlElement[] {
  return (el.childNodes as HtmlNode[]).filter(isElement);
}

function nonEmpty(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed ? trimmed : undefined;
}

/** A segment's size: { percent } from a % width, { flex } from flex-grow or flex, else null. */
function segmentSize(style: Map<string, string>): { percent: number } | { flex: number } | null {
  const width = style.get('width');
  if (width?.endsWith('%')) {
    const n = width.slice(0, -1).trim();
    if (NUMBER.test(n)) return { percent: Number(n) };
  }
  const grow = style.get('flex-grow');
  if (grow !== undefined && NUMBER.test(grow)) return { flex: Number(grow) };
  const flex = style.get('flex')?.split(/\s+/)[0];
  if (flex !== undefined && NUMBER.test(flex)) return { flex: Number(flex) };
  return null;
}

/** The figure's aria-label, else its figcaption text, else null (the caller falls back to 'Chart <n>'). */
function chartTitle(figure: HtmlElement): string | null {
  const label = nonEmpty(attr(figure, 'aria-label'));
  if (label !== undefined) return label;
  for (const child of elementChildren(figure)) {
    if (child.tagName === 'figcaption') {
      const text = nonEmpty(textOf(child));
      if (text !== undefined) return text;
    }
  }
  return null;
}

function rowLabel(track: HtmlElement, n: number): string {
  const parent = track.parentNode;
  if (parent !== null) {
    const siblings = elementChildren(parent as HtmlElement);
    const previous = siblings[siblings.indexOf(track) - 1];
    // The figure's caption is the chart title, never a row label.
    if (previous !== undefined && !hasClass(previous, 'track') && previous.tagName !== 'figcaption') {
      const text = nonEmpty(textOf(previous));
      if (text !== undefined) return text;
    }
  }
  return nonEmpty(attr(track, 'aria-label')) ?? `Row ${n}`;
}

/** Read one figure's rows; a string is the unsupported reason. */
function readRows(figure: HtmlElement, vars: Map<string, string>): BarRow[] | string {
  const tracks: HtmlElement[] = [];
  walk(figure, (el) => {
    if (hasClass(el, 'track')) tracks.push(el);
  });
  if (tracks.length === 0) return 'figure is not a track-and-segment chart';

  const rows: BarRow[] = [];
  for (const [rowIndex, track] of tracks.entries()) {
    const segs = elementChildren(track).filter((el) => hasClass(el, 'seg'));
    const sized: { label: string; color: string; size: { percent: number } | { flex: number } }[] = [];
    for (const [segIndex, seg] of segs.entries()) {
      const raw = inlineStyle(attr(seg, 'style'));
      const style = new Map([...raw].map(([k, v]) => [k, resolveCssVars(v, vars)]));
      const size = segmentSize(style);
      if (size === null) return 'segment with no numeric size';
      const label = nonEmpty(attr(seg, 'title')) ?? nonEmpty(attr(seg, 'aria-label')) ?? textOf(seg);
      const color =
        nonEmpty(style.get('background')) ??
        nonEmpty(style.get('background-color')) ??
        CHART_PALETTE[segIndex % CHART_PALETTE.length];
      sized.push({ label, color, size });
    }
    const flexTotal = sized.some((s) => 'flex' in s.size)
      ? sized.reduce((sum, s) => sum + ('flex' in s.size ? s.size.flex : s.size.percent), 0)
      : undefined;
    if (flexTotal === 0) return 'segment with no numeric size';
    const segments = sized.map((s) => {
      const value = 'flex' in s.size ? s.size.flex : s.size.percent;
      const scaled = flexTotal === undefined ? value : (value / flexTotal) * 100;
      return { label: s.label, value: Math.round(scaled * 100) / 100, color: s.color };
    });
    rows.push({ label: rowLabel(track, rowIndex + 1), segments });
  }
  return rows;
}

/** Draw a bar chart from its data. Deterministic: the same data gives the same string. */
export function renderBarChartSvg(data: BarChartData): string {
  const height = TOP + data.rows.length * (ROW_HEIGHT + ROW_GAP);
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" font-family="system-ui, sans-serif">`,
    `<title>${escapeXml(data.title || 'Chart')}</title>`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
  ];
  if (data.title) {
    parts.push(`<text x="8" y="17" font-size="14" font-weight="bold" fill="#111111">${escapeXml(data.title)}</text>`);
  }
  for (const [i, row] of data.rows.entries()) {
    const y = TOP + i * (ROW_HEIGHT + ROW_GAP);
    const mid = y + ROW_HEIGHT / 2;
    parts.push(
      `<text x="${LABEL_X}" y="${fmt(mid)}" font-size="12" text-anchor="end" dominant-baseline="middle" fill="#111111">${escapeXml(row.label)}</text>`,
    );
    let x = BAR_X;
    for (const seg of row.segments) {
      const w = (seg.value / 100) * BAR_WIDTH;
      const tip = seg.label ? `${seg.label}: ${fmt(seg.value)}%` : `${fmt(seg.value)}%`;
      parts.push(
        `<rect x="${fmt(x)}" y="${y}" width="${fmt(w)}" height="${ROW_HEIGHT}" fill="${escapeXml(seg.color)}"><title>${escapeXml(tip)}</title></rect>`,
      );
      if (w >= MIN_LABELLED && seg.label) {
        parts.push(
          `<text x="${fmt(x + w / 2)}" y="${fmt(mid)}" font-size="11" text-anchor="middle" dominant-baseline="middle" fill="#ffffff">${escapeXml(seg.label)}</text>`,
        );
      }
      x += w;
    }
  }
  parts.push('</svg>');
  return `${parts.join('\n')}\n`;
}

/** One candidate <figure role="img">: a rebuilt chart, an unsupported report, or null. */
export function extractChartElement(
  el: HtmlElement,
  ancestors: HtmlElement[],
  vars: Map<string, string>,
  n: number,
): ExtractedElement {
  if (el.tagName !== 'figure' || attr(el, 'role') !== 'img') return null;
  if (ancestors.some((a) => a.tagName === 'figure' && attr(a, 'role') === 'img')) return null;
  const pageTitle = chartTitle(el);
  const title = pageTitle ?? `Chart ${n}`;
  const rows = readRows(el, vars);
  if (typeof rows === 'string') {
    // A figure that only wraps an inline svg is the svg extractor's diagram, not an unsupported chart.
    let holdsSvg = false;
    walk(el, (child) => {
      if (child.tagName === 'svg') holdsSvg = true;
    });
    if (holdsSvg && rows === 'figure is not a track-and-segment chart') return null;
    return { unsupported: { kind: 'figure', reason: rows, hint: `figure ${n}: "${title}"` } };
  }
  // A fallback title ('Chart <n>') names the manifest entry only; the drawing and
  // its data carry no positional text, so their hash does not depend on position.
  const data: BarChartData = { title: pageTitle ?? '', unit: 'percent', rows };
  return {
    diagram: {
      method: 'rebuilt',
      ext: 'svg',
      title,
      ...(pageTitle === null ? { fallbackTitle: true } : {}),
      content: renderBarChartSvg(data),
      data,
    },
  };
}

/** Every supported bar chart of the page, in document order. */
export function extractCharts(
  root: HtmlNode,
  vars: Map<string, string>,
): { diagrams: ExtractedDiagram[]; unsupported: Unsupported[] } {
  const diagrams: ExtractedDiagram[] = [];
  const unsupported: Unsupported[] = [];
  walk(root, (el, ancestors) => {
    const result = extractChartElement(el, ancestors, vars, diagrams.length + unsupported.length + 1);
    if (result === null) return;
    if ('diagram' in result) diagrams.push(result.diagram);
    else unsupported.push(result.unsupported);
  });
  return { diagrams, unsupported };
}
