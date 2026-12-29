/**
 * The `Citations:` part of `pan memory lint` (PAN-7923 WI-4): which active facts cite lines that
 * changed or a file that is gone. Advisory: it says that a fact may be out of date, never that it is wrong.
 */
import { checkFileCitation, locateCitedFile } from './citation-check.js';
import { readCommittedFile } from './citation-resolve.js';
import { fingerprintLines, parseCitation, type FileCitation } from './citations.js';
import type { MemoryFact } from './store.js';

export interface CitationFinding {
  id: string;
  citation: string;
  /** Only `changed` and `gone` mean that the fact may be out of date. */
  state: 'changed' | 'gone' | 'not-checked' | 'unreadable';
  message: string;
}

function linesText({ start, end }: FileCitation): string {
  return end === undefined || end === start ? `line ${start}` : `lines ${start}-${end}`;
}

/** The fingerprint of a citation that was written by hand without one, from the cited commit. */
async function fingerprintFromCommit(checkoutRoot: string, citation: FileCitation): Promise<{ fingerprint: string } | { reason: string } | null> {
  const { path, sha, start, end } = citation;
  const located = locateCitedFile(checkoutRoot, path);
  if (typeof located === 'string' || start === undefined) return null;
  const short = sha.slice(0, 7);
  const committed = await readCommittedFile(located.real, sha);
  if (!committed.ok) return { reason: committed.missing === 'file' ? `${path} is not in commit ${short}` : `commit ${short} is not in this checkout` };
  const lines = committed.lines.slice(start - 1, end);
  if (lines.length < (end ?? start) - start + 1) return { reason: `${path} has no ${linesText(citation)} in commit ${short}` };
  return { fingerprint: fingerprintLines(lines) };
}

async function checkCitation(checkoutRoot: string | null, text: string, files: Map<string, string[] | null>): Promise<Omit<CitationFinding, 'id' | 'citation'> | null> {
  const parsed = parseCitation(text);
  if (parsed === null) return { state: 'unreadable', message: `cannot read the citation "${text}"` };
  if (parsed.kind !== 'file') return null;
  if (checkoutRoot === null) return { state: 'not-checked', message: 'not checked: a file can be cited only in a project fact' };

  let citation = parsed;
  if (citation.start !== undefined && citation.fingerprint === undefined) {
    const found = await fingerprintFromCommit(checkoutRoot, citation);
    if (found && 'reason' in found) return { state: 'not-checked', message: `not checked: ${found.reason}` };
    if (found) citation = { ...citation, fingerprint: found.fingerprint };
  }
  const state = checkFileCitation(checkoutRoot, citation, files);
  if (state !== 'changed' && state !== 'gone') return null;
  const what = state === 'gone' ? `${citation.path} is gone` : `${citation.path} ${linesText(citation)} changed`;
  return { state, message: `may be out of date, check this fact: ${what} since ${citation.sha.slice(0, 7)}` };
}

export async function findCitationFindings(checkoutRoot: string | null, active: readonly MemoryFact[]): Promise<CitationFinding[]> {
  const files = new Map<string, string[] | null>();
  const findings: CitationFinding[] = [];
  for (const fact of active) {
    for (const citation of fact.citations ?? []) {
      const finding = await checkCitation(checkoutRoot, citation, files);
      if (finding) findings.push({ id: fact.id, citation, ...finding });
    }
  }
  return findings;
}
