import { posix } from 'node:path';
import { parse as parseYaml } from 'yaml';

import type { WikiFrontMatter, WikiToc, WikiTocEntry, WikiTocPart } from './types.js';

export const NAV_BEGIN = '<!-- NAV:BEGIN -->';
export const NAV_END = '<!-- NAV:END -->';
export const OKF_INDEX_BEGIN = '<!-- OKF:INDEX:BEGIN -->';

const TOC_ENTRY_RE = /^\s*(\d+)\.\s+\[(.+?)\]\(([^)\s#]+)\)(.*)$/;
const PART_HEADING_RE = /^##\s+(.*)$/;
const DESCRIPTION_PREFIXES = [' — ', ' – ', ' - '];

function isFenceToggle(line: string): boolean {
  return /^\s*```/.test(line);
}

/**
 * Apply the reading path grammar (strategy S6) line by line.
 */
export function parseToc(text: string, tocPath: string): WikiToc {
  const lines = text.split('\n');
  const parts: WikiTocPart[] = [];
  let currentPart: WikiTocPart | null = null;
  let introLines: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    if (isFenceToggle(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = PART_HEADING_RE.exec(line);
    if (headingMatch) {
      currentPart = { title: stripHeadingId(headingMatch[1].trim()), intro: '', entries: [] };
      parts.push(currentPart);
      introLines = [];
      continue;
    }

    const entryMatch = TOC_ENTRY_RE.exec(line);
    if (entryMatch) {
      if (!currentPart) {
        currentPart = { title: '', intro: '', entries: [] };
        parts.push(currentPart);
      }
      const [, numStr, title, href, rest] = entryMatch;
      const resolved = resolveWikiHref(tocPath, href);
      if (resolved === null) continue;
      let description = rest;
      for (const prefix of DESCRIPTION_PREFIXES) {
        if (description.startsWith(prefix)) {
          description = description.slice(prefix.length);
          break;
        }
      }
      description = description.trim();
      currentPart.entries.push({
        number: Number(numStr),
        title,
        path: resolved,
        description,
        line: lineNo,
      });
      continue;
    }

    if (line.trim() !== '' && currentPart && currentPart.entries.length === 0) {
      introLines.push(line.trim());
      currentPart.intro = introLines.join(' ').trim();
    }
  }

  const resultParts = parts.filter((part) => !(part.entries.length === 0 && part.title === ''));
  return { path: tocPath, parts: resultParts };
}

function posixDirname(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

/**
 * Resolve a Markdown href relative to `fromPath`'s folder, per strategy S6's resolution rule.
 */
export function resolveWikiHref(fromPath: string, href: string): string | null {
  if (href === '') return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href)) return null;
  if (href.startsWith('/') || href.startsWith('#')) return null;

  let stripped = href;
  const hashIdx = stripped.indexOf('#');
  const qIdx = stripped.indexOf('?');
  let cutIdx = -1;
  if (hashIdx !== -1 && qIdx !== -1) cutIdx = Math.min(hashIdx, qIdx);
  else if (hashIdx !== -1) cutIdx = hashIdx;
  else if (qIdx !== -1) cutIdx = qIdx;
  if (cutIdx !== -1) stripped = stripped.slice(0, cutIdx);

  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }
  if (decoded === '' || decoded.endsWith('/')) return null;

  const fromDir = posixDirname(fromPath);
  const resultSegments = fromDir === '' ? [] : fromDir.split('/');
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (resultSegments.length === 0) return null;
      resultSegments.pop();
    } else {
      resultSegments.push(segment);
    }
  }

  const result = resultSegments.join('/');
  if (result === '' || result.endsWith('/')) return null;
  return result;
}

function maskInlineCode(line: string): string {
  let result = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      const runStart = i;
      let runLen = 0;
      while (i < line.length && line[i] === '`') {
        runLen++;
        i++;
      }
      const closer = '`'.repeat(runLen);
      const closeIdx = line.indexOf(closer, i);
      if (closeIdx === -1) {
        result += ' '.repeat(line.length - runStart);
        i = line.length;
      } else {
        const spanLen = closeIdx + runLen - runStart;
        result += ' '.repeat(spanLen);
        i = closeIdx + runLen;
      }
    } else {
      result += line[i];
      i++;
    }
  }
  return result;
}

// The link text excludes `[` as well as `]` (PAN-6403): with only `]` excluded,
// a line of many `[` and no `]` made every start position scan to the end of the
// line, quadratic time. Nested brackets never matched either way.
const INLINE_LINK_RE = /!?\[[^\][]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g;

/**
 * Every inline Markdown link and image outside fenced code blocks, inline code spans,
 * and the navigation footer.
 */
export function extractLinks(text: string): { href: string; line: number }[] {
  const stripped = stripNavBlock(text);
  const lines = stripped.split('\n');
  const results: { href: string; line: number }[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isFenceToggle(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const masked = maskInlineCode(line);
    let match: RegExpExecArray | null;
    INLINE_LINK_RE.lastIndex = 0;
    while ((match = INLINE_LINK_RE.exec(masked)) !== null) {
      results.push({ href: match[1], line: i + 1 });
    }
  }

  return results;
}

/**
 * Remove the last NAV_BEGIN…NAV_END block and the blank lines directly before it,
 * keeping any content that follows the block. Markers inside a fenced code block
 * (for example a documented example of the footer) are ignored, like `parseToc`
 * and `extractLinks` already ignore fenced content.
 */
export function stripNavBlock(text: string): string {
  const lines = text.split('\n');

  let inFence = false;
  let pendingBegin = -1;
  let lastBegin = -1;
  let lastEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isFenceToggle(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const trimmed = line.trim();
    if (trimmed === NAV_BEGIN) {
      pendingBegin = i;
    } else if (trimmed === NAV_END && pendingBegin !== -1) {
      lastBegin = pendingBegin;
      lastEnd = i;
      pendingBegin = -1;
    }
  }

  if (lastBegin === -1 || lastEnd === -1) return text;

  let cutStart = lastBegin;
  while (cutStart > 0 && lines[cutStart - 1].trim() === '') cutStart--;

  const kept = [...lines.slice(0, cutStart), ...lines.slice(lastEnd + 1)].join('\n');
  return kept.replace(/\n*$/, '') + '\n';
}

/**
 * Render the navigation footer block (no trailing newline).
 */
export function renderNavBlock(input: {
  previous?: { title: string; href: string };
  contents: string;
  next?: { title: string; href: string };
}): string {
  const escape = (s: string): string => s.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  const segments: string[] = [];
  if (input.previous) {
    segments.push(`Previous: [${escape(input.previous.title)}](${input.previous.href})`);
  }
  segments.push(`[Contents](${input.contents})`);
  if (input.next) {
    segments.push(`Next: [${escape(input.next.title)}](${input.next.href})`);
  }
  return `${NAV_BEGIN}\n---\n${segments.join(' | ')}\n${NAV_END}`;
}

/**
 * Replace a page's navigation footer: strip the old one, then one blank line, then
 * `block`, then exactly one trailing newline. Normalizes `stripNavBlock`'s trailing
 * newlines first, so this is idempotent regardless of how many newlines the input
 * page ended with (zero, one, or several).
 */
export function replaceNavBlock(text: string, block: string): string {
  const stripped = stripNavBlock(text).replace(/\n*$/, '');
  return `${stripped}\n\n${block}\n`;
}

/**
 * The POSIX relative path from the folder of `fromPath` to `toPath`.
 */
export function relativeHref(fromPath: string, toPath: string): string {
  const fromDir = posixDirname(fromPath);
  return posix.relative(fromDir, toPath);
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
  }
  return [];
}

/** `sources` entries: plain strings in wikis and OKF v0.1, `{ id, resource, title }` objects in OKF v0.2. */
function toSourceStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return toStringArray(value);
  return value.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [String(item)];
    const { resource, title, id } = item as Record<string, unknown>;
    const label = [resource, title, id].find((v): v is string => typeof v === 'string' && v.trim() !== '');
    return label === undefined ? [] : [label];
  });
}

/**
 * Parse optional `---`-delimited YAML front matter from the top of a page.
 */
export function parseWikiFrontMatter(text: string): { frontMatter: WikiFrontMatter; body: string } {
  const empty: WikiFrontMatter = { tags: [], sources: [] };
  const lines = text.split('\n');

  if (lines[0] !== '---') {
    return { frontMatter: empty, body: text };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { frontMatter: empty, body: text };
  }

  const yamlText = lines.slice(1, endIdx).join('\n');
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch {
    return { frontMatter: empty, body: text };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { frontMatter: empty, body: text };
  }

  const obj = parsed as Record<string, unknown>;
  const body = lines.slice(endIdx + 1).join('\n');
  const frontMatter: WikiFrontMatter = {
    tags: toStringArray(obj.tags),
    sources: toSourceStrings(obj.sources),
  };
  if (typeof obj.title === 'string') frontMatter.title = obj.title;
  if (typeof obj.type === 'string') frontMatter.type = obj.type;
  if (typeof obj.area === 'string') frontMatter.area = obj.area;
  if (typeof obj.description === 'string') frontMatter.description = obj.description;
  if (obj.updated instanceof Date) {
    frontMatter.updated = obj.updated.toISOString().slice(0, 10);
  } else if (typeof obj.updated === 'string') {
    frontMatter.updated = obj.updated;
  }

  return { frontMatter, body };
}

const HEADING_RE = /^#\s+(.+)$/;

/** okf#14 section ID suffix; same rule as HEADING_ID_PATTERN in frontend lib/remarkHeadingSlugs.ts. */
const TRAILING_HEADING_ID_RE = /\s+\{#[A-Za-z0-9][A-Za-z0-9_.:-]*\}\s*$/;

/** Removes a trailing `{#id}` (okf#14) from a heading's text; leaves other text unchanged. */
export function stripHeadingId(text: string): string {
  return text.replace(TRAILING_HEADING_ID_RE, '');
}

/**
 * Front matter title, else the first `# ` heading, else the file name without `.md`.
 */
export function pageTitle(frontMatter: WikiFrontMatter, body: string, path: string): string {
  if (frontMatter.title) return frontMatter.title;

  for (const line of body.split('\n')) {
    const match = HEADING_RE.exec(line);
    if (match) return stripHeadingId(match[1].trim());
  }

  const base = path.split('/').pop() ?? path;
  return base.endsWith('.md') ? base.slice(0, -3) : base;
}
