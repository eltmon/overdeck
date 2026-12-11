/**
 * Plain file-scan search for the wiki viewer (PAN-6403 D14).
 *
 * Case-insensitive substring match over `.md`, `.mdx` and `.markdown` files,
 * one hit per file (the first matching line), at most `limit` hits. No git, no
 * index, no regular expressions. Skips dot entries, node_modules and symlinks.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

export interface WikiSearchHit {
  path: string;
  line: number;
  preview: string;
}

const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx', '.markdown']);
const MAX_FILE_BYTES = 2_000_000;
const PREVIEW_CHARS = 200;

async function collectMarkdownFiles(rootReal: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(dir: string, prefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const wikiPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(join(dir, entry.name), wikiPath);
      } else if (entry.isFile() && MARKDOWN_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        files.push(wikiPath);
      }
    }
  }
  await visit(rootReal, '');
  return files.sort();
}

export async function searchWiki(rootReal: string, query: string, opts?: { limit?: number }): Promise<WikiSearchHit[]> {
  const limit = opts?.limit ?? 50;
  const needle = query.trim().toLowerCase();
  if (!needle) return [];

  const hits: WikiSearchHit[] = [];
  for (const path of await collectMarkdownFiles(rootReal)) {
    if (hits.length >= limit) break;
    const abs = join(rootReal, ...path.split('/'));
    let text: string;
    try {
      if ((await stat(abs)).size > MAX_FILE_BYTES) continue;
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex((line) => line.toLowerCase().includes(needle));
    if (index === -1) continue;
    hits.push({ path, line: index + 1, preview: lines[index].trim().slice(0, PREVIEW_CHARS) });
  }
  return hits;
}
