/**
 * The extraction run (PAN-6400, WI-5, D8, D14): turn one HTML snapshot into
 * diagram files and manifest entries, with no model. Ids are stable across
 * versions: an extracted diagram is matched to an existing entry of the
 * same artifact by content hash, then by title, then by order. Screenshot
 * entries and the snapshot folder are never touched.
 *
 * Import this module directly; it is deliberately not re-exported from
 * src/lib/wiki/index.ts, which the dashboard server loads (it pulls parse5).
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { collectCssVariables } from './css-vars.js';
import { extractChartElement } from './extract-charts.js';
import { extractMermaidElement } from './extract-mermaid.js';
import { extractSvgElement } from './extract-svg.js';
import { parseHtml, styleTexts, walk } from './html.js';
import { assetsDir, hashContent, readManifest, writeManifest } from './manifest.js';
import { readSnapshot } from './snapshot.js';
import type { ArtifactMeta, ArtifactRef, DiagramEntry, ExtractedDiagram, Unsupported } from './types.js';

export interface ExtractResult {
  /** Ids whose file was written: changed and new diagrams, and unchanged ones whose file was missing. */
  written: string[];
  unchanged: string[];
  superseded: string[];
  needsReview: string[];
  unsupported: Unsupported[];
}

interface Found {
  diagram: ExtractedDiagram;
  hash: string;
}

/** Every diagram of the page in document order, from one walk. */
function collect(html: string): { found: Found[]; unsupported: Unsupported[] } {
  const root = parseHtml(html);
  const vars = collectCssVariables(styleTexts(root));
  const found: Found[] = [];
  const unsupported: Unsupported[] = [];
  const seen = { svg: 0, chart: 0, mermaid: 0 };
  walk(root, (el, ancestors) => {
    const svg = extractSvgElement(el, ancestors, vars, seen.svg + 1);
    const chart = svg === null ? extractChartElement(el, ancestors, vars, seen.chart + 1) : null;
    const mermaid = svg === null && chart === null ? extractMermaidElement(el, ancestors, seen.mermaid + 1) : null;
    const result = svg ?? chart ?? mermaid;
    if (result === null) return;
    if (svg !== null) seen.svg++;
    else if (chart !== null) seen.chart++;
    else seen.mermaid++;
    if ('diagram' in result) found.push({ diagram: result.diagram, hash: hashContent(result.diagram.content) });
    else unsupported.push(result.unsupported);
  });
  return { found, unsupported };
}

function sourceDate(updatedAt: string): string {
  const m = /^\d{4}-\d{2}-\d{2}/.exec(updatedAt);
  if (m) return m[0];
  const t = Date.parse(updatedAt);
  return Number.isNaN(t) ? '' : new Date(t).toISOString().slice(0, 10);
}

function setSource(entry: DiagramEntry, meta: ArtifactMeta): void {
  entry.source_version = meta.version;
  entry.source_date = sourceDate(meta.updated_at);
  entry.source_title = meta.title;
  entry.source_url = meta.url;
}

function byId(a: DiagramEntry, b: DiagramEntry): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function writeAsset(absAssets: string, relPath: string, content: string): Promise<void> {
  const path = join(absAssets, relPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

function dataJson(data: unknown): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

/** Write a diagram's file, and its data file when it has one. */
async function writeDiagram(absAssets: string, entry: DiagramEntry, diagram: ExtractedDiagram): Promise<void> {
  await writeAsset(absAssets, entry.file, diagram.content);
  if (entry.data !== undefined && diagram.data !== undefined) {
    await writeAsset(absAssets, entry.data, dataJson(diagram.data));
  }
}

/** Extract one snapshot's diagrams into the assets folder and update the manifest. */
export async function extractArtifact(rootDir: string, ref: ArtifactRef): Promise<ExtractResult> {
  const result: ExtractResult = { written: [], unchanged: [], superseded: [], needsReview: [], unsupported: [] };
  const { meta, content } = await readSnapshot(rootDir, ref);
  if (meta.kind !== 'html') {
    result.unsupported.push({
      kind: meta.kind,
      reason: 'only HTML snapshots are extracted',
      hint: `${meta.slug}@${meta.version}`,
    });
    return result;
  }

  const { found, unsupported } = collect(content.toString('utf8'));
  result.unsupported = unsupported;

  const manifest = await readManifest(rootDir);
  const absAssets = join(rootDir, await assetsDir(rootDir));
  const previous = manifest.diagrams
    .filter((e) => e.source_slug === meta.slug && e.status === 'current' && e.method !== 'screenshot')
    .sort(byId);
  const taken = new Set<DiagramEntry>();
  const match: (DiagramEntry | undefined)[] = found.map(() => undefined);
  const changed = new Set<number>();

  // Pass A: same content.
  found.forEach((f, i) => {
    const entry = previous.find((e) => !taken.has(e) && e.content_hash === f.hash);
    if (entry !== undefined) {
      taken.add(entry);
      match[i] = entry;
    }
  });
  // Pass B: same method and title. A positional fallback title ('Diagram <n>')
  // says nothing about which picture it is, so it never matches here.
  found.forEach((f, i) => {
    if (match[i] !== undefined || f.diagram.fallbackTitle === true) return;
    const entry = previous.find((e) => !taken.has(e) && e.method === f.diagram.method && e.title === f.diagram.title);
    if (entry !== undefined) {
      taken.add(entry);
      match[i] = entry;
      changed.add(i);
    }
  });
  // Pass C: same method, paired in order.
  for (const method of ['copied', 'rebuilt', 'source'] as const) {
    const free = previous.filter((e) => !taken.has(e) && e.method === method);
    found.forEach((f, i) => {
      if (match[i] !== undefined || f.diagram.method !== method) return;
      const entry = free.shift();
      if (entry === undefined) return;
      taken.add(entry);
      match[i] = entry;
      changed.add(i);
    });
  }

  const prefix = meta.slug.slice(0, 8);
  let highest = 0;
  for (const e of manifest.diagrams) {
    const m = e.id.startsWith(`${prefix}-`) ? /^(\d+)$/.exec(e.id.slice(prefix.length + 1)) : null;
    if (m) highest = Math.max(highest, Number(m[1]));
  }

  for (const [i, f] of found.entries()) {
    const entry = match[i];
    if (entry !== undefined && !changed.has(i)) {
      setSource(entry, meta);
      const missing =
        !(await exists(join(absAssets, entry.file))) ||
        (entry.data !== undefined && !(await exists(join(absAssets, entry.data))));
      if (missing) {
        await writeDiagram(absAssets, entry, f.diagram);
        result.written.push(entry.id);
      } else {
        result.unchanged.push(entry.id);
      }
      continue;
    }
    if (entry !== undefined) {
      if (f.diagram.data !== undefined && entry.data === undefined) {
        entry.data = `diagrams/${meta.slug}/${entry.id}.json`;
      }
      entry.content_hash = f.hash;
      entry.title = f.diagram.title;
      setSource(entry, meta);
      entry.needs_review = true;
      await writeDiagram(absAssets, entry, f.diagram);
      result.written.push(entry.id);
      result.needsReview.push(entry.id);
      continue;
    }
    highest++;
    const id = `${prefix}-${String(highest).padStart(2, '0')}`;
    const created: DiagramEntry = {
      id,
      file: `diagrams/${meta.slug}/${id}.${f.diagram.ext}`,
      ...(f.diagram.data !== undefined ? { data: `diagrams/${meta.slug}/${id}.json` } : {}),
      title: f.diagram.title,
      source_slug: meta.slug,
      source_version: '',
      source_title: '',
      source_url: '',
      source_date: '',
      method: f.diagram.method,
      content_hash: f.hash,
      pages: [],
      status: 'current',
      alt: '',
      needs_review: true,
    };
    setSource(created, meta);
    await writeDiagram(absAssets, created, f.diagram);
    manifest.diagrams.push(created);
    result.written.push(id);
    result.needsReview.push(id);
  }

  for (const entry of previous) {
    if (taken.has(entry)) continue;
    entry.status = 'superseded';
    result.superseded.push(entry.id);
  }

  await writeManifest(rootDir, manifest);
  return result;
}
