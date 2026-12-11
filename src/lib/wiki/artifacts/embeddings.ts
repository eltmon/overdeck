/**
 * Diagram embeddings in wiki pages (PAN-6400, D10, D15). Two forms:
 *
 *   ![alt](../assets/diagrams/<slug>/<id>.svg)
 *   *Figure: <caption>. Source: [<title>](<url>), version <v>.*
 *
 * and, for a Mermaid source, a marker comment, a `mermaid` fence and the
 * same caption line after the closing fence. Imported by lint.ts: it must
 * not import the HTML or extraction modules.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveWikiHref } from '../format.js';
import { scanWiki } from '../scan.js';
import { assetsDir, galleryPath, readManifest, writeManifest } from './manifest.js';
import type { DiagramEntry } from './types.js';

export interface Embedding {
  /** Wiki-root-relative page path. */
  page: string;
  /** 1-based line of the image or the marker comment. */
  line: number;
  form: 'image' | 'fence';
  alt: string;
  /** Wiki-root-relative path of the diagram file; '' for a marker whose id is not in the manifest. */
  target: string;
  /** The marker's id (fence form only). */
  id?: string;
  caption: string | null;
  captionLine: number | null;
  captionVersion: string | null;
}

export const DIAGRAM_MARKER_RE = /^<!-- diagram: ([A-Za-z0-9._-]+) -->$/;
const CAPTION_RE = /^\*Figure:.*Source: \[.+\]\(.+\), version (.+)\.\*$/;
const IMAGE_RE = /!\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g;
const FENCE_RE = /^\s*```/;
const MERMAID_OPEN_RE = /^\s*```\s*mermaid\s*$/;
const VERSION_TOKEN = ', version ';

/** Blank out inline code spans so an image inside backticks is not an embedding. */
function maskInlineCode(line: string): string {
  return line.replace(/(`+)[^`]*?\1/g, (span) => ' '.repeat(span.length));
}

/** A line without the '\r' a CRLF page leaves at its end. */
function bare(line: string | undefined): string | undefined {
  return line?.endsWith('\r') ? line.slice(0, -1) : line;
}

function readCaption(lines: string[], index: number): Pick<Embedding, 'caption' | 'captionLine' | 'captionVersion'> {
  const text = bare(lines[index]);
  const m = text === undefined ? null : CAPTION_RE.exec(text);
  if (text === undefined || m === null) return { caption: null, captionLine: null, captionVersion: null };
  return { caption: text, captionLine: index + 1, captionVersion: m[1] };
}

function pageEmbeddings(page: string, text: string, assetsPrefix: string, fileOfId: Map<string, string>): Embedding[] {
  const lines = text.split('\n');
  const out: Embedding[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = inFence ? null : DIAGRAM_MARKER_RE.exec(bare(line) ?? '');
    if (marker !== null && MERMAID_OPEN_RE.test(lines[i + 1] ?? '')) {
      let close = i + 2;
      while (close < lines.length && !FENCE_RE.test(lines[close])) close++;
      const id = marker[1];
      out.push({
        page,
        line: i + 1,
        form: 'fence',
        alt: '',
        target: fileOfId.get(id) ?? '',
        id,
        ...readCaption(lines, close + 1),
      });
      i = close;
      continue;
    }
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    IMAGE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    const masked = maskInlineCode(line);
    while ((m = IMAGE_RE.exec(masked)) !== null) {
      const target = resolveWikiHref(page, m[2]);
      if (target === null || !target.startsWith(assetsPrefix)) continue;
      out.push({ page, line: i + 1, form: 'image', alt: m[1].trim(), target, ...readCaption(lines, i + 1) });
    }
  }
  return out;
}

/** Every diagram embedding in the wiki's pages (the gallery page excluded): an image under <assets>/diagrams/, or a marked mermaid fence. */
export async function findEmbeddings(rootDir: string): Promise<Embedding[]> {
  const [scan, assets, gallery, manifest] = await Promise.all([
    scanWiki(rootDir),
    assetsDir(rootDir),
    galleryPath(rootDir),
    readManifest(rootDir),
  ]);
  const fileOfId = new Map(manifest.diagrams.map((d) => [d.id, `${assets}/${d.file}`]));
  const out: Embedding[] = [];
  for (const { path } of scan.pages) {
    if (path === gallery) continue;
    const text = await readFile(join(rootDir, path), 'utf8');
    out.push(...pageEmbeddings(path, text, `${assets}/diagrams/`, fileOfId));
  }
  return out;
}

/** The manifest entry an embedding shows, if any. */
export function entryForEmbedding(
  embedding: Embedding,
  byId: Map<string, DiagramEntry>,
  byTarget: Map<string, DiagramEntry>,
): DiagramEntry | undefined {
  return embedding.form === 'fence' ? byId.get(embedding.id ?? '') : byTarget.get(embedding.target);
}

/** Lookup tables from a manifest: by id, and by wiki-root-relative file path. */
export function indexManifest(
  diagrams: DiagramEntry[],
  assets: string,
): { byId: Map<string, DiagramEntry>; byTarget: Map<string, DiagramEntry> } {
  return {
    byId: new Map(diagrams.map((d) => [d.id, d])),
    byTarget: new Map(diagrams.map((d) => [`${assets}/${d.file}`, d])),
  };
}

/**
 * Rewrite each manifest entry's `pages` from the embeddings (a sorted set),
 * and each caption's `version <v>` token to its entry's source_version (D15).
 * A page is written only when one of its caption lines changed.
 */
export async function syncManifestPages(rootDir: string): Promise<{ pagesChanged: string[]; captionsChanged: string[] }> {
  const [embeddings, manifest, assets] = await Promise.all([
    findEmbeddings(rootDir),
    readManifest(rootDir),
    assetsDir(rootDir),
  ]);
  const { byId, byTarget } = indexManifest(manifest.diagrams, assets);

  const pagesOf = new Map<DiagramEntry, Set<string>>();
  const edits = new Map<string, Map<number, string>>();
  const captionsChanged = new Set<string>();
  for (const embedding of embeddings) {
    const entry = entryForEmbedding(embedding, byId, byTarget);
    if (entry === undefined) continue;
    const pages = pagesOf.get(entry) ?? new Set<string>();
    pages.add(embedding.page);
    pagesOf.set(entry, pages);

    if (embedding.caption === null || embedding.captionLine === null) continue;
    if (embedding.captionVersion === entry.source_version) continue;
    const cut = embedding.caption.lastIndexOf(VERSION_TOKEN) + VERSION_TOKEN.length;
    const rewritten = `${embedding.caption.slice(0, cut)}${entry.source_version}.*`;
    const pageEdits = edits.get(embedding.page) ?? new Map<number, string>();
    pageEdits.set(embedding.captionLine, rewritten);
    edits.set(embedding.page, pageEdits);
    captionsChanged.add(entry.id);
  }

  const pagesChanged: string[] = [];
  for (const entry of manifest.diagrams) {
    const pages = [...(pagesOf.get(entry) ?? [])].sort();
    if (JSON.stringify(pages) === JSON.stringify(entry.pages)) continue;
    entry.pages = pages;
    pagesChanged.push(entry.id);
  }
  if (pagesChanged.length > 0) await writeManifest(rootDir, manifest);

  for (const [page, pageEdits] of edits) {
    const path = join(rootDir, page);
    const lines = (await readFile(path, 'utf8')).split('\n');
    for (const [lineNo, text] of pageEdits) {
      lines[lineNo - 1] = lines[lineNo - 1].endsWith('\r') ? `${text}\r` : text;
    }
    await writeFile(path, lines.join('\n'), 'utf8');
  }

  return { pagesChanged: pagesChanged.sort(), captionsChanged: [...captionsChanged].sort() };
}
