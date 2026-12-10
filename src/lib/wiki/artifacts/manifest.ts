/**
 * The diagrams manifest, `<assets>/diagrams.yaml` (PAN-6400, D6): the single
 * record of which artifact version each diagram came from and which pages
 * use it. node:fs/promises only; this module is imported by lint.ts, so it
 * must not import the HTML or extraction modules.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import type { DiagramEntry, DiagramManifest } from './types.js';

const MANIFEST_FILE = 'diagrams.yaml';

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The assets folder, relative to the wiki root: 'wiki/assets' when <root>/wiki is a directory, else 'assets'. */
export async function assetsDir(rootDir: string): Promise<string> {
  return (await isDirectory(join(rootDir, 'wiki'))) ? 'wiki/assets' : 'assets';
}

/** The gallery page, relative to the wiki root: 'wiki/diagrams.md' when <root>/wiki is a directory, else 'diagrams.md'. */
export async function galleryPath(rootDir: string): Promise<string> {
  return (await isDirectory(join(rootDir, 'wiki'))) ? 'wiki/diagrams.md' : 'diagrams.md';
}

async function manifestPath(rootDir: string): Promise<string> {
  return join(rootDir, await assetsDir(rootDir), MANIFEST_FILE);
}

/** Read the manifest; `{ version: 1, diagrams: [] }` when the file is absent. */
export async function readManifest(rootDir: string): Promise<DiagramManifest> {
  let text: string;
  try {
    text = await readFile(await manifestPath(rootDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, diagrams: [] };
    throw err;
  }
  const parsed = (parseYaml(text) ?? {}) as { version?: unknown; diagrams?: unknown };
  if (parsed.version !== 1) {
    throw new Error('Unsupported diagrams.yaml version');
  }
  const diagrams = Array.isArray(parsed.diagrams) ? (parsed.diagrams as DiagramEntry[]) : [];
  return { version: 1, diagrams };
}

/** Copy an entry with its keys in the order of the format section; `data` only when defined. */
function orderedEntry(entry: DiagramEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { id: entry.id, file: entry.file };
  if (entry.data !== undefined) out.data = entry.data;
  out.title = entry.title;
  out.source_slug = entry.source_slug;
  out.source_version = entry.source_version;
  out.source_title = entry.source_title;
  out.source_url = entry.source_url;
  out.source_date = entry.source_date;
  out.method = entry.method;
  out.content_hash = entry.content_hash;
  out.pages = [...entry.pages];
  out.status = entry.status;
  out.alt = entry.alt;
  out.needs_review = entry.needs_review;
  return out;
}

/** Write the manifest: entries sorted by id, keys in the format-section order. */
export async function writeManifest(rootDir: string, manifest: DiagramManifest): Promise<void> {
  const diagrams = [...manifest.diagrams]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(orderedEntry);
  const path = await manifestPath(rootDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyYaml({ version: 1, diagrams }), 'utf8');
}

/** 'sha256:' + the hex digest of the content. A string is hashed as UTF-8. */
export function hashContent(content: string | Buffer): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}
