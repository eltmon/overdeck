/**
 * Render `pan conversations search` transcript hits (PAN-3771). Mirrors the
 * table/brief/ids shapes of `format.ts`'s summary-catalog formatters.
 */
import chalk from 'chalk';
import type { ConversationSemanticStatus } from '../../../lib/conversation-search/ranker.js';
import type { TranscriptSearchHit } from './transcript-search.js';

const EXCERPT_OPEN = '⦇';
const EXCERPT_CLOSE = '⦈';

function cutEnd(str: string, max: number): string {
  if (str.length <= max) return str;
  return str.slice(0, max - 1) + '…';
}

function formatUtc(iso: string): string {
  try {
    return new Date(iso).toISOString().replace('T', ' ').slice(0, 16);
  } catch {
    return iso;
  }
}

/** One excerpt line: matched segments bolded, whitespace collapsed, cut to `max` visible characters. PAN-6774: the cut runs on plain text and bold is applied after it, so a cut never drops a style reset. */
export function excerptLine(hit: TranscriptSearchHit, max = 160): string {
  const source = hit.excerptSegments.length > 0
    ? hit.excerptSegments
    : [{ text: hit.excerpt.replaceAll(EXCERPT_OPEN, '').replaceAll(EXCERPT_CLOSE, ''), match: false }];
  // Collapse whitespace runs across segment boundaries and drop leading whitespace.
  const segments: Array<{ text: string; match: boolean }> = [];
  let lastWasSpace = true;
  for (const segment of source) {
    let text = '';
    for (const ch of segment.text) {
      if (/\s/.test(ch)) {
        if (!lastWasSpace) text += ' ';
        lastWasSpace = true;
      } else {
        text += ch;
        lastWasSpace = false;
      }
    }
    segments.push({ text, match: segment.match });
  }
  // Drop trailing whitespace.
  for (let i = segments.length - 1; i >= 0; i--) {
    const trimmed = segments[i]!.text.trimEnd();
    segments[i] = { ...segments[i]!, text: trimmed };
    if (trimmed.length > 0) break;
  }
  const plainLength = segments.reduce((n, s) => n + s.text.length, 0);
  const budget = plainLength <= max ? plainLength : max - 1;
  let out = '';
  let used = 0;
  for (const segment of segments) {
    if (used >= budget) break;
    const text = segment.text.slice(0, budget - used);
    used += text.length;
    if (text.length > 0) out += segment.match ? chalk.bold(text) : text;
  }
  return plainLength <= max ? out : out + '…';
}

/** `null` when the semantic leg needs no caveat (off entirely, or it ran clean). */
export function semanticNote(semantic: ConversationSemanticStatus | null): string | null {
  if (!semantic) return null;
  switch (semantic.state) {
    case 'ok':
      return null;
    case 'off':
      return 'keyword and title matches only';
    case 'dropped':
      return semantic.reason === 'timed-out'
        ? 'meaning-based matches skipped (took too long)'
        : 'meaning-based matches skipped (embedding failed)';
    case 'building':
      return `meaning-based index being prepared (${semantic.progressPercent}% done)`;
    default:
      return null;
  }
}

export function formatTranscriptTable(
  hits: TranscriptSearchHit[],
  opts: { offset: number; durationMs: number; semantic: ConversationSemanticStatus | null },
): void {
  const cols = [
    { label: 'Conversation', width: 28 },
    { label: 'Title', width: 32 },
    { label: 'Project', width: 16 },
    { label: 'Last match', width: 16 },
    { label: 'Match', width: 5 },
  ];
  const header = cols.map((col) => col.label.padEnd(col.width)).join(' ');
  console.log(chalk.bold(header));
  console.log(chalk.dim('─'.repeat(Math.max(header.length, 80))));

  for (const hit of hits) {
    const conversation = cutEnd(hit.conversationId, 28).padEnd(28);
    const title = cutEnd(hit.title ?? '—', 32).padEnd(32);
    const project = cutEnd(hit.projectKey ?? '—', 16).padEnd(16);
    const lastMatch = (hit.lastMatchAt ? formatUtc(hit.lastMatchAt) : '—').padEnd(16);
    console.log(`${conversation} ${title} ${project} ${lastMatch} ${hit.matchTier}`);
    console.log(chalk.dim(`  ${excerptLine(hit)}`));
  }

  const note = semanticNote(opts.semantic);
  const showing = `${opts.offset + 1}–${opts.offset + hits.length}`;
  const footer = `  Mode: transcript · showing ${showing} · ${opts.durationMs}ms${note ? ` · ${note}` : ''}`;
  console.log(chalk.dim(footer));
}

export function formatTranscriptBrief(hits: TranscriptSearchHit[]): void {
  for (const hit of hits) {
    const date = hit.lastMatchAt ? formatUtc(hit.lastMatchAt) : '—';
    console.log(`${hit.conversationId}  ${hit.title ?? '—'}  ${date}  — ${excerptLine(hit, 60)}`);
  }
}

export function formatTranscriptIds(hits: TranscriptSearchHit[]): void {
  for (const hit of hits) console.log(hit.conversationId);
}
