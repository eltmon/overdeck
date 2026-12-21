/**
 * PAN-5786: the one-time import of review approvals made before the server
 * recorded them (`review-run-records.ts`).
 *
 * Before PAN-5786 a polyrepo approval's reviewed heads lived only on the
 * workspace journal. The merge now reads only the server's record, so an
 * approval that was waiting to merge when this shipped is imported once, the
 * first time the dashboard runs this code, under the PAN-5782 rule
 * (`recordedReviewedHeads`): written by `pan admin specialists done`, its run
 * dispatched, and its heads proven against the run id, or backfilled from a
 * workspace that still hashes to it. A review run that was dispatched but had
 * no verdict yet is imported as a dispatch when the workspace still hashes to
 * its run id, so its verdict can be recorded.
 *
 * The import never reads a journal again once it has finished on a database,
 * so a journal line written after that point is never evidence. An issue the
 * server already holds a record for is skipped: its record is newer.
 */
import { existsSync } from 'node:fs';

import { getAgentState } from '../agents/agent-state-read.js';
import { snapshotWorkspaceHeads } from '../git-utils.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { listWorkspaces } from '../workspaces/resolver.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import {
  appendReviewRunRecordsIfNone,
  legacyReviewImportDone,
  listReviewRunRecords,
  markLegacyReviewImportDone,
} from './review-run-records.js';
import { anchorMatchesRun, journalReviewedHeads, type ProvenReviewedHeads } from './reviewed-heads.js';

export interface LegacyReviewImportDeps {
  /** Issue workspaces: the issue and the workspace directory. */
  issueWorkspaces: () => Array<{ issueId: string; path: string }>;
  isPolyrepo: (issueId: string, path: string) => boolean;
  journalHeads: (path: string, issueId: string) => Promise<ProvenReviewedHeads | { refusal: string }>;
  snapshot: (issueId: string, path: string) => Promise<string | null | undefined>;
  reviewAgentRunId: (issueId: string) => string | null | undefined;
}

const defaultDeps: LegacyReviewImportDeps = {
  issueWorkspaces: () => listWorkspaces()
    .filter((workspace) => workspace.issueId && existsSync(workspace.path))
    .map((workspace) => ({ issueId: workspace.issueId!.toUpperCase(), path: workspace.path })),
  isPolyrepo: (issueId, path) => resolveWorkspaceRepoRoots(issueId, path).some((root) => root.isPolyrepo),
  journalHeads: (path, issueId) => journalReviewedHeads(path, issueId),
  snapshot: (issueId, path) => snapshotWorkspaceHeads(issueId, path),
  reviewAgentRunId: (issueId) => getAgentState(`agent-${issueId.toLowerCase()}-review`)?.reviewRunId ?? null,
};

/** Import every polyrepo workspace's waiting approval or in-flight run once; returns the issues imported. */
export async function importLegacyReviewRecords(deps: LegacyReviewImportDeps = defaultDeps): Promise<string[]> {
  if (legacyReviewImportDone()) return [];
  const imported: string[] = [];
  for (const { issueId, path } of deps.issueWorkspaces()) {
    try {
      // PAN-6944: a spanning issue never had legacy records to import; its reviews are recorded per member.
      if (hasRegisteredMembers(issueId) || !deps.isPolyrepo(issueId, path) || listReviewRunRecords(issueId).length > 0) continue;
      const proven = await deps.journalHeads(path, issueId);
      // Both rows land together or not at all, and only if no dispatch was
      // recorded for the issue while the journal was being read.
      if ('heads' in proven) {
        if (appendReviewRunRecordsIfNone(issueId, [
          { issueId, runId: proven.runId, kind: 'dispatched', anchor: proven.anchor, source: 'legacy-import' },
          { issueId, runId: proven.runId, kind: 'verdict', verdict: 'APPROVED', anchor: proven.anchor, source: 'legacy-import' },
        ])) imported.push(issueId);
        continue;
      }
      const runId = deps.reviewAgentRunId(issueId);
      const snapshot = runId ? (await deps.snapshot(issueId, path))?.trim() : null;
      if (runId && snapshot && anchorMatchesRun(snapshot, runId, issueId)
        && appendReviewRunRecordsIfNone(issueId, [{ issueId, runId, kind: 'dispatched', anchor: snapshot, source: 'legacy-import' }])) {
        imported.push(issueId);
      }
    } catch (error) {
      console.warn(`[review-records] Could not import the review record of ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  markLegacyReviewImportDone();
  if (imported.length > 0) console.log(`[review-records] Imported the review record of ${imported.join(', ')} from their workspace journals (PAN-5786)`);
  return imported;
}

let importing: Promise<void> | null = null;

/**
 * Run the import once per process, and wait for it. The dashboard starts it
 * at boot; the merge and the verdict route wait for it, so a merge right
 * after a restart never refuses an approval the import would have carried.
 */
export function ensureLegacyReviewImport(): Promise<void> {
  importing ??= importLegacyReviewRecords().then(() => undefined, (error) => {
    importing = null;
    console.warn(`[review-records] The review record import failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  return importing;
}

/** Test seam: forget the per-process import promise. */
export function _resetLegacyReviewImportForTests(): void {
  importing = null;
}
