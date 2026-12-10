import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { extractLinks, resolveWikiHref } from './format.js';
import { syncNav } from './nav.js';
import { secretPatternsIn } from './redact.js';
import { scanWiki } from './scan.js';

export type WikiFindingCode =
  | 'broken-link'
  | 'orphan-page'
  | 'missing-from-toc'
  | 'toc-duplicate'
  | 'toc-missing-file'
  | 'toc-numbering'
  | 'nav-stale'
  | 'index-toc-link'
  | 'page-without-source'
  | 'note-claim-without-source'
  | 'stale-page'
  | 'secret-suspected';

export interface WikiFinding {
  code: WikiFindingCode;
  severity: 'error' | 'warning';
  path: string;
  line?: number;
  message: string;
}

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const NOTE_CLAIM_LINE_RE = /^\s*[-*]\s+/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const READ_CONCURRENCY = 16;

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

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await stat(absPath);
    return true;
  } catch {
    return false;
  }
}

async function listMarkdownFiles(rootDir: string, subDir = ''): Promise<string[]> {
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
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(relPath);
      }
    }
    for (const sub of subdirs) await walk(sub);
  }

  await walk(subDir);
  return files;
}

function sortFindings(findings: WikiFinding[]): WikiFinding[] {
  return [...findings].sort(
    (a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0) || a.code.localeCompare(b.code),
  );
}

/**
 * Deterministic findings for a wiki: structure (broken links, orphans,
 * reading-path problems, stale footers, the index/reading-path link) and
 * content (sources, note citations, stale pages, suspected secrets).
 * D5, FR-4, FR-6.
 */
export async function lintWiki(rootDir: string, opts?: { staleDays?: number; now?: Date }): Promise<WikiFinding[]> {
  const staleDays = opts?.staleDays ?? 90;
  const now = opts?.now ?? new Date();

  const scan = await scanWiki(rootDir);
  const findings: WikiFinding[] = [];

  const indexText = await readFile(join(rootDir, 'index.md'), 'utf8');
  const pageTexts = await mapConcurrent(scan.pages, READ_CONCURRENCY, async (p) => ({
    path: p.path,
    text: await readFile(join(rootDir, p.path), 'utf8'),
  }));
  const pageTextByPath = new Map(pageTexts.map(({ path, text }) => [path, text]));

  const linkSources: { from: string; text: string }[] = [{ from: 'index.md', text: indexText }];
  let tocText = '';
  if (scan.toc !== null) {
    tocText = await readFile(join(rootDir, scan.toc.path), 'utf8');
    linkSources.push({ from: scan.toc.path, text: tocText });
  }
  linkSources.push(...pageTexts.map(({ path, text }) => ({ from: path, text })));

  // broken-link
  for (const source of linkSources) {
    for (const { href, line } of extractLinks(source.text)) {
      if (href === '' || URL_SCHEME_RE.test(href) || href.startsWith('/') || href.startsWith('#')) continue;
      const resolved = resolveWikiHref(source.from, href);
      const ok = resolved !== null && (await pathExists(join(rootDir, resolved)));
      if (!ok) {
        findings.push({ code: 'broken-link', severity: 'error', path: source.from, line, message: `Broken link: ${href}` });
      }
    }
  }

  // orphan-page
  const inbound = new Set(scan.links.map((l) => l.to));
  for (const page of scan.pages) {
    if (!inbound.has(page.path)) {
      findings.push({
        code: 'orphan-page',
        severity: 'warning',
        path: page.path,
        message: `Orphan page: no inbound link to ${page.path}`,
      });
    }
  }

  // page-without-source (karpathy kind only)
  if (scan.kind === 'karpathy') {
    for (const page of scan.pages) {
      if (page.frontMatter.sources.length > 0) continue;
      const hasRawLink = scan.links.some((l) => l.from === page.path && l.to.startsWith('raw/'));
      if (hasRawLink) continue;
      const text = pageTextByPath.get(page.path) ?? '';
      if (text.includes('(src:')) continue;
      findings.push({
        code: 'page-without-source',
        severity: 'warning',
        path: page.path,
        message: `Page has no source: ${page.path}`,
      });
    }
  }

  // note-claim-without-source
  const noteFiles = await listMarkdownFiles(rootDir, 'raw/notes');
  for (const file of noteFiles) {
    const text = await readFile(join(rootDir, file), 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (NOTE_CLAIM_LINE_RE.test(line) && !line.includes('(src:')) {
        findings.push({
          code: 'note-claim-without-source',
          severity: 'warning',
          path: file,
          line: i + 1,
          message: 'Claim has no source: missing (src: <file>, <date>)',
        });
      }
    }
  }

  // stale-page
  const staleThresholdMs = staleDays * MS_PER_DAY;
  for (const page of scan.pages) {
    const updated = page.frontMatter.updated;
    if (!updated) continue;
    const updatedDate = new Date(updated);
    if (Number.isNaN(updatedDate.getTime())) continue;
    if (now.getTime() - updatedDate.getTime() > staleThresholdMs) {
      findings.push({
        code: 'stale-page',
        severity: 'warning',
        path: page.path,
        message: `Page not updated in over ${staleDays} days`,
      });
    }
  }

  // secret-suspected
  const allMdFiles = await listMarkdownFiles(rootDir, '');
  for (const file of allMdFiles) {
    const text = await readFile(join(rootDir, file), 'utf8');
    for (const pattern of secretPatternsIn(text)) {
      findings.push({ code: 'secret-suspected', severity: 'error', path: file, message: `Suspected secret: ${pattern}` });
    }
  }

  if (scan.toc === null) {
    findings.push({
      code: 'missing-from-toc',
      severity: 'error',
      path: 'index.md',
      message: 'No reading path: wiki/toc.md is missing',
    });
    return sortFindings(findings);
  }

  const toc = scan.toc;
  const pagePaths = new Set(scan.pages.map((p) => p.path));
  const seen = new Set<string>();
  let expectedNumber = 1;
  let numberingReported = false;

  for (const part of toc.parts) {
    for (const entry of part.entries) {
      if (!numberingReported && entry.number !== expectedNumber) {
        findings.push({
          code: 'toc-numbering',
          severity: 'warning',
          path: toc.path,
          line: entry.line,
          message: `Reading-path numbering is out of order at ${entry.number}`,
        });
        numberingReported = true;
      }
      expectedNumber++;

      if (!pagePaths.has(entry.path)) {
        findings.push({
          code: 'toc-missing-file',
          severity: 'error',
          path: toc.path,
          line: entry.line,
          message: `Reading-path entry has no file: ${entry.path}`,
        });
        continue;
      }
      if (seen.has(entry.path)) {
        findings.push({
          code: 'toc-duplicate',
          severity: 'error',
          path: toc.path,
          line: entry.line,
          message: `Duplicate reading-path entry: ${entry.path}`,
        });
        continue;
      }
      seen.add(entry.path);
    }
  }

  for (const path of pagePaths) {
    if (!seen.has(path)) {
      findings.push({
        code: 'missing-from-toc',
        severity: 'error',
        path,
        message: `Page missing from the reading path: ${path}`,
      });
    }
  }

  const navResult = await syncNav(rootDir, { check: true });
  for (const path of navResult.changed) {
    findings.push({ code: 'nav-stale', severity: 'error', path, message: `Navigation footer is stale: ${path}` });
  }

  const indexLinks = extractLinks(indexText);
  const firstResolved = indexLinks.length > 0 ? resolveWikiHref('index.md', indexLinks[0].href) : null;
  if (firstResolved !== toc.path) {
    findings.push({
      code: 'index-toc-link',
      severity: 'error',
      path: 'index.md',
      message: `index.md's first link does not point to the reading path (${toc.path})`,
    });
  }

  return sortFindings(findings);
}
