/**
 * The diagrams gallery page (PAN-6400, WI-6, FR-8): every current diagram
 * with its caption and the pages that use it, generated from the manifest
 * between GALLERY markers. Text outside the markers, including a navigation
 * footer, is kept.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { NAV_BEGIN, relativeHref } from '../format.js';
import { scanWiki } from '../scan.js';
import { assetsDir, galleryPath, readManifest } from './manifest.js';
import type { DiagramEntry } from './types.js';

export const GALLERY_BEGIN = '<!-- GALLERY:BEGIN -->';
export const GALLERY_END = '<!-- GALLERY:END -->';

/** Square brackets would end a Markdown link text early. */
function linkText(text: string): string {
  return text.replace(/[[\]]/g, '');
}

/** The caption line of D10, citing the entry's artifact and version. */
export function captionLine(caption: string, entry: DiagramEntry): string {
  return `*Figure: ${caption}. Source: [${linkText(entry.source_title)}](${entry.source_url}), version ${entry.source_version}.*`;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function byTitleThenId(a: DiagramEntry, b: DiagramEntry): number {
  if (a.source_title !== b.source_title) return a.source_title < b.source_title ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function renderBlock(rootDir: string, gallery: string): Promise<string> {
  const [manifest, assets, scan] = await Promise.all([readManifest(rootDir), assetsDir(rootDir), scanWiki(rootDir)]);
  const titles = new Map(scan.pages.map((p) => [p.path, p.title]));
  const current = manifest.diagrams.filter((d) => d.status === 'current').sort(byTitleThenId);

  const lines: string[] = [GALLERY_BEGIN, ''];
  if (current.length === 0) lines.push('No diagrams yet.', '');
  for (const entry of current) {
    const filePath = `${assets}/${entry.file}`;
    lines.push(`## ${entry.title}`, '');
    if (entry.method === 'source') {
      const source = (await readText(join(rootDir, filePath))) ?? '';
      lines.push(`<!-- diagram: ${entry.id} -->`, '```mermaid', ...source.replace(/\n+$/, '').split('\n'), '```');
    } else {
      lines.push(`![${linkText(entry.alt)}](${relativeHref(gallery, filePath)})`);
    }
    lines.push(captionLine(entry.title, entry), '');
    const pages = [...entry.pages].sort();
    lines.push(
      pages.length === 0
        ? 'Not placed on a page yet.'
        : `Used on: ${pages.map((p) => `[${linkText(titles.get(p) ?? p)}](${relativeHref(gallery, p)})`).join(', ')}`,
      '',
    );
  }
  lines.push(GALLERY_END);
  return lines.join('\n');
}

function newPage(block: string, assets: string): string {
  return [
    '---',
    'title: Diagrams',
    'type: Reference',
    '---',
    '',
    '# Diagrams',
    '',
    `This page is generated from the diagrams manifest (\`${assets}/diagrams.yaml\`) by \`pan wiki artifact gallery\`; change the manifest, not this list.`,
    '',
    block,
    '',
  ].join('\n');
}

/** Write the gallery page; `changed` is false when the file already held the same text. */
export async function syncGallery(rootDir: string): Promise<{ path: string; changed: boolean }> {
  const path = await galleryPath(rootDir);
  const absPath = join(rootDir, path);
  const block = await renderBlock(rootDir, path);
  const existing = await readText(absPath);

  let next: string;
  if (existing === null) {
    next = newPage(block, await assetsDir(rootDir));
  } else {
    const begin = existing.indexOf(GALLERY_BEGIN);
    const end = begin === -1 ? -1 : existing.indexOf(GALLERY_END, begin);
    if (begin !== -1 && end !== -1) {
      next = existing.slice(0, begin) + block + existing.slice(end + GALLERY_END.length);
    } else {
      // No markers yet: add the block before a navigation footer, else at the end.
      const nav = existing.lastIndexOf(NAV_BEGIN);
      next =
        nav === -1
          ? `${existing.replace(/\n*$/, '')}\n\n${block}\n`
          : `${existing.slice(0, nav).replace(/\n*$/, '')}\n\n${block}\n\n${existing.slice(nav)}`;
    }
  }

  if (next === existing) return { path, changed: false };
  await writeFile(absPath, next, 'utf8');
  return { path, changed: true };
}
