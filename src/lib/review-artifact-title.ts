import { readFile } from 'node:fs/promises';
import { Effect } from 'effect';
import { findPlan } from './xbrief/io.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips a leading `<ID>` or `[<ID>]` prefix (plus separators) from a title.
 * The bare-id form only matches when the id is followed by end of string,
 * whitespace or a separator — "PAN-60581" and "PAN-1A" must not match "PAN-1".
 */
export function stripIssueIdPrefix(title: string, issueId: string): string {
  const escaped = escapeRegExp(issueId);
  const pattern = new RegExp(
    `^\\s*(?:\\[${escaped}\\]|${escaped}(?=$|[\\s:\\-\u2013\u2014|]))\\s*[:\\-\u2013\u2014|]*\\s*`,
    'i',
  );
  const match = pattern.exec(title);
  return match ? title.slice(match[0].length).trim() : title;
}

const MAX_TITLE_LENGTH = 200;

/**
 * Formats a review artifact (PR/MR) title as `<ID>: <title>`, falling back to
 * the bare id when there's no usable title, and truncating to at most 200
 * chars (ending in '…') so forges never reject an oversized title.
 */
export function formatReviewArtifactTitle(issueId: string, issueTitle: string | null | undefined): string {
  const collapsed = (issueTitle ?? '').replace(/\s+/g, ' ').trim();
  const rest = collapsed ? stripIssueIdPrefix(collapsed, issueId) : '';
  if (!rest) return issueId;

  const full = `${issueId}: ${rest}`;
  if (full.length <= MAX_TITLE_LENGTH) return full;
  let cut = MAX_TITLE_LENGTH - 1;
  const precedingCode = full.charCodeAt(cut - 1);
  if (precedingCode >= 0xd800 && precedingCode <= 0xdbff) cut -= 1; // don't split a surrogate pair
  return `${full.slice(0, cut)}…`;
}

/** Reads `plan.title` of the plan at `knownPlanPath`, else of the workspace's own xBRIEF plan. Never throws — returns null on any error. */
export async function readPlanIssueTitle(workspacePath: string, knownPlanPath?: string | null): Promise<string | null> {
  try {
    const planPath = knownPlanPath ?? await Effect.runPromise(findPlan(workspacePath));
    if (!planPath) return null;
    const raw = await readFile(planPath, 'utf-8');
    const doc = JSON.parse(raw) as { plan?: { title?: unknown } };
    const title = doc.plan?.title;
    return typeof title === 'string' && title.length > 0 ? title : null;
  } catch {
    return null;
  }
}
