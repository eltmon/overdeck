import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { relativeHref, renderNavBlock, replaceNavBlock } from './format.js';
import { scanWiki } from './scan.js';

export interface NavResult {
  /** Pages whose footer was written (or would be, with check). */
  changed: string[];
  /** Pages of the wiki that the reading path does not list. */
  missingFromToc: string[];
  /** Reading path entries whose file does not exist. */
  missingFiles: string[];
}

/**
 * Rewrite the navigation footer of every page listed in the reading path,
 * so Previous and Next match reading-path order (FR-3, NFR-4).
 */
export async function syncNav(rootDir: string, opts?: { check?: boolean }): Promise<NavResult> {
  const check = opts?.check ?? false;
  const scan = await scanWiki(rootDir);
  if (scan.toc === null) {
    throw new Error('No reading path: create wiki/toc.md first');
  }
  const toc = scan.toc;

  const pageByPath = new Set(scan.pages.map((p) => p.path));
  const order: { path: string; title: string }[] = [];
  const seen = new Set<string>();
  const missingFiles: string[] = [];

  for (const part of toc.parts) {
    for (const entry of part.entries) {
      if (!pageByPath.has(entry.path)) {
        missingFiles.push(entry.path);
        continue;
      }
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      order.push({ path: entry.path, title: entry.title });
    }
  }

  const orderedPaths = new Set(order.map((o) => o.path));
  const missingFromToc = scan.pages
    .map((p) => p.path)
    .filter((p) => !orderedPaths.has(p))
    .sort();

  const changed: string[] = [];

  for (let i = 0; i < order.length; i++) {
    const { path } = order[i];
    const previous =
      i > 0 ? { title: order[i - 1].title, href: relativeHref(path, order[i - 1].path) } : undefined;
    const next =
      i < order.length - 1 ? { title: order[i + 1].title, href: relativeHref(path, order[i + 1].path) } : undefined;
    const contents = relativeHref(path, toc.path);

    const block = renderNavBlock({ previous, contents, next });
    const absPath = join(rootDir, path);
    const currentText = await readFile(absPath, 'utf8');
    const nextText = replaceNavBlock(currentText, block);

    if (nextText !== currentText) {
      changed.push(path);
      if (!check) {
        await writeFile(absPath, nextText, 'utf8');
      }
    }
  }

  return { changed, missingFromToc, missingFiles };
}
