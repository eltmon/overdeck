import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { OKF_INDEX_BEGIN, extractLinks, pageTitle, parseToc, parseWikiFrontMatter, resolveWikiHref } from './format.js';
import type { WikiKind, WikiLink, WikiPage, WikiRootRef, WikiScan, WikiToc } from './types.js';

const SKIP_DIR_NAMES = new Set(['node_modules', 'workspaces', 'dist', 'build']);
const ROOT_EXCLUDED_FILES = new Set(['index.md', 'log.md', 'CLAUDE.md', 'AGENTS.md', 'README.md']);
const CONCURRENCY = 16;

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

async function isFile(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

/**
 * Both `index.md` and `log.md` exist as files in `dir`.
 */
export async function isWikiRoot(dir: string): Promise<boolean> {
  const [hasIndex, hasLog] = await Promise.all([isFile(join(dir, 'index.md')), isFile(join(dir, 'log.md'))]);
  return hasIndex && hasLog;
}

async function detectKind(absDir: string): Promise<WikiKind> {
  try {
    const text = await readFile(join(absDir, 'index.md'), 'utf8');
    return text.includes(OKF_INDEX_BEGIN) ? 'okf' : 'karpathy';
  } catch {
    return 'karpathy';
  }
}

/**
 * Breadth-first search for wiki roots under `dir`, depth 0 = `dir` itself.
 * Skips dot-folders and node_modules/workspaces/dist/build, and does not
 * descend into a folder once it is identified as a wiki root.
 */
export async function findWikiRoots(dir: string, opts?: { maxDepth?: number }): Promise<WikiRootRef[]> {
  const maxDepth = opts?.maxDepth ?? 3;
  const results: WikiRootRef[] = [];
  let queue: { absPath: string; depth: number }[] = [{ absPath: dir, depth: 0 }];

  while (queue.length > 0) {
    const next: { absPath: string; depth: number }[] = [];
    for (const { absPath, depth } of queue) {
      if (await isWikiRoot(absPath)) {
        results.push({ basePath: toPosix(relative(dir, absPath)), kind: await detectKind(absPath) });
        continue;
      }
      if (depth >= maxDepth) continue;

      let entries;
      try {
        entries = await readdir(absPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue;
        next.push({ absPath: join(absPath, entry.name), depth: depth + 1 });
      }
    }
    queue = next;
  }

  results.sort((a, b) => a.basePath.localeCompare(b.basePath));
  return results;
}

async function findReadingPathFile(rootDir: string): Promise<string | null> {
  if (await isFile(join(rootDir, 'wiki/toc.md'))) return 'wiki/toc.md';
  if (await isFile(join(rootDir, 'toc.md'))) return 'toc.md';
  return null;
}

async function walkFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(relDir: string): Promise<void> {
    const absDir = relDir === '' ? rootDir : join(rootDir, relDir);
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        subdirs.push(relPath);
      } else if (entry.isFile()) {
        files.push(relPath);
      }
    }
    for (const sub of subdirs) await walk(sub);
  }

  await walk('');
  return files;
}

function isPageFile(relPath: string, tocPath: string | null): boolean {
  if (!relPath.endsWith('.md')) return false;
  if (relPath === 'raw' || relPath.startsWith('raw/')) return false;
  if (tocPath !== null && relPath === tocPath) return false;
  if (!relPath.includes('/') && ROOT_EXCLUDED_FILES.has(relPath)) return false;
  return true;
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Scan a wiki root: pages, inter-file links (navigation footers excluded) and
 * the reading path, if one exists.
 */
export async function scanWiki(rootDir: string): Promise<WikiScan> {
  if (!(await isWikiRoot(rootDir))) {
    throw new Error(`Not a wiki root: ${rootDir}`);
  }

  const indexText = await readFile(join(rootDir, 'index.md'), 'utf8');
  const kind: WikiKind = indexText.includes(OKF_INDEX_BEGIN) ? 'okf' : 'karpathy';

  const tocPath = await findReadingPathFile(rootDir);
  const allFiles = await walkFiles(rootDir);
  const fileSet = new Set(allFiles);

  const pageFiles = allFiles.filter((f) => isPageFile(f, tocPath)).sort();
  const pageTexts = await mapConcurrent(pageFiles, CONCURRENCY, async (path) => ({
    path,
    text: await readFile(join(rootDir, path), 'utf8'),
  }));
  const pages: WikiPage[] = pageTexts.map(({ path, text }) => {
    const { frontMatter, body } = parseWikiFrontMatter(text);
    return { path, title: pageTitle(frontMatter, body, path), frontMatter };
  });

  let toc: WikiToc | null = null;
  let tocText = '';
  if (tocPath !== null) {
    tocText = await readFile(join(rootDir, tocPath), 'utf8');
    toc = parseToc(tocText, tocPath);
  }

  const linkSources: { from: string; text: string }[] = [{ from: 'index.md', text: indexText }];
  if (tocPath !== null) linkSources.push({ from: tocPath, text: tocText });
  linkSources.push(...pageTexts.map(({ path, text }) => ({ from: path, text })));

  const links: WikiLink[] = [];
  for (const source of linkSources) {
    for (const { href, line } of extractLinks(source.text)) {
      const resolved = resolveWikiHref(source.from, href);
      if (resolved !== null && fileSet.has(resolved)) {
        links.push({ from: source.from, to: resolved, line });
      }
    }
  }

  return { kind, home: 'index.md', pages, links, toc };
}
