import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { extractLinks, resolveWikiHref } from './format.js';
import { syncNav } from './nav.js';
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

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await stat(absPath);
    return true;
  } catch {
    return false;
  }
}

function sortFindings(findings: WikiFinding[]): WikiFinding[] {
  return [...findings].sort(
    (a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0) || a.code.localeCompare(b.code),
  );
}

/**
 * Deterministic structural findings for a wiki: broken links, orphans,
 * reading-path problems, stale footers and the index/reading-path link
 * (D5, FR-4). WI-4b adds the content-rule codes to the same function.
 */
export async function lintWiki(rootDir: string, opts?: { staleDays?: number; now?: Date }): Promise<WikiFinding[]> {
  void opts;
  const scan = await scanWiki(rootDir);
  const findings: WikiFinding[] = [];

  const indexText = await readFile(join(rootDir, 'index.md'), 'utf8');
  const pageTexts = await Promise.all(
    scan.pages.map(async (p) => ({ from: p.path, text: await readFile(join(rootDir, p.path), 'utf8') })),
  );

  const linkSources: { from: string; text: string }[] = [{ from: 'index.md', text: indexText }];
  let tocText = '';
  if (scan.toc !== null) {
    tocText = await readFile(join(rootDir, scan.toc.path), 'utf8');
    linkSources.push({ from: scan.toc.path, text: tocText });
  }
  linkSources.push(...pageTexts);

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
