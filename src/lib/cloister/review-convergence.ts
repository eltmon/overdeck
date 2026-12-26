/**
 * Reads the blockers of a review run from its report files. `review-rounds.ts`
 * compares the rounds.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { PAN_DIRNAME, WORKSPACE_RUNTIME_DIRNAME } from '../pan-dir/types.js';
import { findBlockingFindings, parseBlockingFinding, synthesisBlockingHeadings, type BlockingFinding } from '../review-findings.js';

export interface ReviewCycleEntry {
  cycle: number;
  runId: string;
  atCommit?: string;
  blockingCount: number;
  recordedAt: string;
}

/**
 * Find the latest review run directory in a workspace.
 * Looks for 'agent-*-review-*' directories under .pan/review, falling back to .overdeck/review.
 * Returns null if no run directory is found.
 */
export function findLatestReviewRunDir(workspacePath: string): string | null {
  const paths = [
    join(workspacePath, PAN_DIRNAME, 'review'),
    join(workspacePath, WORKSPACE_RUNTIME_DIRNAME, 'review'),
  ];

  for (const reviewDir of paths) {
    if (!existsSync(reviewDir)) continue;

    try {
      const entries = readdirSync(reviewDir);
      const reviewDirs = entries.filter(name => /^agent-.*-review-/.test(name));
      if (reviewDirs.length === 0) continue;

      // Sort by mtime descending (newest first)
      const sorted = reviewDirs
        .map(name => ({ name, mtime: statSync(join(reviewDir, name)).mtime.getTime() }))
        .sort((a, b) => b.mtime - a.mtime);

      return join(reviewDir, sorted[0].name);
    } catch {
      continue;
    }
  }

  return null;
}

/**
 * The blockers of one review run: from synthesis.md when it has the section, else from every report in
 * the folder. Null when the run left no report.
 */
export function blockingFindingsForRun(runDir: string): BlockingFinding[] | null {
  const synthesisPath = join(runDir, 'synthesis.md');
  if (existsSync(synthesisPath)) {
    try {
      const body = readFileSync(synthesisPath, 'utf8');
      if (body.includes('## Blocking Findings')) return synthesisBlockingHeadings(body).map(parseBlockingFinding);
    } catch {
      // Fall through to the reports.
    }
  }

  try {
    const reports = readdirSync(runDir).filter((name) => name.endsWith('.md') && name !== 'synthesis.md');
    if (reports.length === 0) return null;
    // A self-review `review.md` is written in the synthesis layout, not the per-lane report layout
    // (`### !` markers). The lane parser read every such round as zero blockers (PAN-3705).
    return reports.map((name) => readFileSync(join(runDir, name), 'utf8'))
      .flatMap((body) => (body.includes('## Blocking Findings') ? synthesisBlockingHeadings(body) : findBlockingFindings(body)))
      .map(parseBlockingFinding);
  } catch {
    return null;
  }
}
