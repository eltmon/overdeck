/** Shared verification contracts used by the runner and its process supervisor. */

/** The `skipped` reason when the PR merged while verification ran (`skipMergedVerification`). */
export const MERGED_VERIFICATION_REASON =
  'The pull request already merged; pre-merge verification no longer applies.';

export type VerificationRunnerOutcome =
  | { outcome: 'passed' }
  | { outcome: 'skipped'; reason: string }
  | {
    outcome: 'deferred';
    reason: string;
    /**
     * PAN-4531: the agent committed past the head under verification, so the
     * run stopped. The supervisor restarts on the new head; doors never see it.
     */
    superseded?: { from: string | undefined; to: string | undefined };
  }
  | { outcome: 'failed'; failedCheck: string; cycleCount: number; maxCycles: number }
  | { outcome: 'error'; message: string };

export interface WorkspaceInfo {
  isRemote: boolean;
  vmName?: string;
}

export interface VerificationRunnerOptions {
  syncTargetBranch?: boolean;
  /** Skip the plan checklist gate: strike workspaces, and adopted PR workspaces with no xBRIEF (PAN-4786). */
  skipPlanChecklist?: boolean;
  /** PAN-2487: receives human-readable gate progress lines (ship-log mirror). */
  onGateLog?: (line: string) => void;
}
