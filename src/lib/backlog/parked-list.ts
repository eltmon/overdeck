/**
 * The file half of "is this issue parked?" (PAN-7962). An issue is parked when it has a parked label
 * (`hasParkedLabel` in `pickup.ts`) or a line in `<planHome>/.pan/parked.md`. Every reader asks these
 * two, so the pickup gate, the order books and the issue page cannot disagree.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { RALLY_ID } from '../issue-id-pattern.js';
import { issueProjectPath } from '../issue-project-path.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';

const ID = `[*_\`]*(${RALLY_ID}|[A-Z][A-Z0-9]*-\\d+)(?![A-Za-z0-9])[*_\`]*`;
/**
 * The ids that a list item starts with: `- PAN-1: why`, `- **PAN-1** (what): why`, `- PAN-1, PAN-2: why`.
 * The mark stands at the start of the line, so an issue that only the reason names is not parked, also
 * not when the reason is wrapped or has its own list.
 */
const ITEM = new RegExp(`^((?:[-*+]|\\d+[.)])\\s+)(${ID}(?:\\s*(?:,\\s*and\\s|,|&|and\\s)\\s*${ID})*)`, 'i');

/** One line of the file as its mark, the ids it parks (upper case) and the rest; null for any other line. */
export function parkedItem(line: string): { mark: string; ids: string[]; rest: string } | null {
  const match = ITEM.exec(line);
  if (!match) return null;
  const ids = [...match[2]!.matchAll(new RegExp(ID, 'gi'))].map((id) => id[1]!.toUpperCase());
  return { mark: match[1]!, ids, rest: line.slice(match[0].length) };
}

export function parkedIssuesIn(text: string): Set<string> {
  return new Set(text.split('\n').flatMap((line) => parkedItem(line)?.ids ?? []));
}

/** Who parked an issue (PAN-8472). */
export type Parker = { readonly kind: 'person' } | { readonly kind: 'agent'; readonly name: string };

/** The mark that ends an agent's line: `[parked by agent <name> on <date>]`. Anything without it is a person's. */
const AGENT_MARK = /\s*\[parked by agent ([^[\]]+) on \d{4}-\d{2}-\d{2}\]\s*$/;

export function agentMark(name: string, date: string): string {
  return `[parked by agent ${name} on ${date}]`;
}

/** The agent that parked the issue, when every line that parks it has an agent's mark; else null. */
export function parkedByAgent(text: string, issueId: string): string | null {
  const id = issueId.toUpperCase();
  const names = text.split('\n')
    .filter((line) => parkedItem(line)?.ids.includes(id))
    .map((line) => AGENT_MARK.exec(line)?.[1] ?? null);
  return names.length > 0 && names.every((name) => name !== null) ? names.at(-1)! : null;
}

/** The text without the agent's mark on the issue's lines, which makes the hold a person's. */
export function withoutAgentMark(text: string, issueId: string): string {
  const id = issueId.toUpperCase();
  return text.split('\n').map((line) => (parkedItem(line)?.ids.includes(id) ? line.replace(AGENT_MARK, '') : line)).join('\n');
}

export function parkedListPath(projectPath: string): string {
  return join(getProjectPanPaths(projectPath).panDir, 'parked.md');
}

const NONE: ReadonlySet<string> = new Set();
/** By file, reused while its mtime and size hold. */
const cache = new Map<string, { mtimeMs: number; size: number; issues: ReadonlySet<string> }>();

/** The issues that a project's file parks, in upper case. No file parks none. */
export function parkedListOf(projectPath: string): ReadonlySet<string> {
  const path = parkedListPath(projectPath);
  try {
    const { mtimeMs, size } = statSync(path);
    const known = cache.get(path);
    if (known && known.mtimeMs === mtimeMs && known.size === size) return known.issues;
    const issues = parkedIssuesIn(readFileSync(path, 'utf8'));
    cache.set(path, { mtimeMs, size, issues });
    return issues;
  } catch {
    return NONE;
  }
}

/** Whether the file of the issue's own project parks it. */
export function isListedAsParked(issueId: string): boolean {
  const projectPath = issueProjectPath(issueId);
  return projectPath !== null && parkedListOf(projectPath).has(issueId.toUpperCase());
}
