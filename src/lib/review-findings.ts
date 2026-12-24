/**
 * Review findings parsing and analysis.
 * Shared utilities for extracting and counting blocking findings from report and synthesis formats.
 */

export interface ReviewCycleEntry {
  cycle: number;
  runId: string;
  atCommit?: string;
  blockingCount: number;
  recordedAt: string;
}

/**
 * Extract a markdown section by heading.
 * Returns the content between a heading (e.g., "## Findings") and the next heading or EOF.
 */
export function extractMarkdownSection(markdown: string, heading: string): string {
  const pattern = new RegExp(`^##\\s+${heading}\\s*\\r?\\n([\\s\\S]*?)(?=^##\\s+|(?![\\s\\S]))`, 'im');
  return markdown.match(pattern)?.[1]?.trim() ?? '';
}

/**
 * Find blocking findings in a report markdown section.
 * Returns titles of findings marked with '!' or '⊗'.
 */
export function findBlockingFindings(markdown: string): string[] {
  const findings = extractMarkdownSection(markdown, 'Findings');
  if (!findings || /^none\.?$/i.test(findings)) return [];

  const blockers: string[] = [];
  const headingPattern = /^###\s*(?:!|⊗)\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = headingPattern.exec(findings)) !== null) {
    blockers.push(match[1]!.trim());
  }
  return blockers;
}

/**
 * The headings of the blockers in a report of the synthesis layout. An approved
 * report has none, and "Prior blocker: fixed" is a note about an earlier round:
 * both used to count as blockers, so an approval did not end a review loop.
 */
export function synthesisBlockingHeadings(body: string): string[] {
  if (/^##\s+Verdict:?\s*\**APPROVED\b/im.test(body)) return [];
  const section = extractMarkdownSection(body, 'Blocking Findings');
  return [...section.matchAll(/^###\s+(.+)$/gm)].map((match) => match[1]!.trim()).filter((heading) => !/^prior\b/i.test(heading));
}

/** What a blocker is recognised by when it comes back in a later round (PAN-7298). */
export interface BlockingFinding {
  heading: string;
  /** `correctness`; empty when the heading names none. */
  categories: string[];
  /** The files the heading names, without line numbers: a fix moves the lines. */
  files: string[];
  /** The heading without category and place, lower case, letters and digits only. */
  title: string;
}

/** A path with a folder, or a bare name with a known extension or of a known kind. */
const FILE_IN_PLACE = /(?:[\w@.-]+\/)+[\w@.-]*\w|[\w@.-]*\w\.(?:[cm]?[jt]sx?|mdx?|json|ya?ml|toml|css|html|sh|py|sql|java|kt|swift|go|rs)\b|\b(?:Dockerfile|Makefile)\b/g;

/** Reads `[correctness] It counts too much — \`src/lib/a.ts:12\``. */
export function parseBlockingFinding(heading: string): BlockingFinding {
  const category = /^\[([^\]]+)\]\s*/.exec(heading);
  const text = category ? heading.slice(category[0].length) : heading;
  const dash = text.lastIndexOf(' — ');
  const place = dash === -1 ? '' : text.slice(dash);
  return {
    heading,
    categories: (category?.[1] ?? '').toLowerCase().split(/[\/,]/).map((part) => part.trim()).filter(Boolean),
    files: [...new Set(place.match(FILE_IN_PLACE) ?? [])],
    title: (dash === -1 ? text : text.slice(0, dash)).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(),
  };
}

function sameFile(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** The same category at the same file; by title when one of them names no file. */
export function isSameBlocker(a: BlockingFinding, b: BlockingFinding): boolean {
  const sameCategory = a.categories.some((category) => b.categories.includes(category)) || (a.categories.length === 0 && b.categories.length === 0);
  if (!sameCategory) return false;
  if (a.files.length > 0 && b.files.length > 0) return a.files.some((file) => b.files.some((other) => sameFile(file, other)));
  return a.title !== '' && a.title === b.title;
}
