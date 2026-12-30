/** Shared Definition-of-Done row definitions and gate result types. */
import { userInfo } from 'node:os';

export type DodRowId =
  | 'review'
  | 'tests'
  | 'verification'
  | 'merged'
  | 'post-merge'
  | 'main-verify'
  | 'ship'
  | 'deploy'
  | 'teardown';

export interface DodRowDef {
  id: DodRowId;
  num: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  title: string;
  expected: string;
  overridable: boolean;
}

export const DOD_ROWS: readonly DodRowDef[] = [
  {
    id: 'review',
    num: 1,
    title: 'Review passed',
    expected: 'review passed (forge approval, or a trusted Overdeck verdict comment approving the PR head), or tracker-closed with landed work and no negative review verdict',
    overridable: true,
  },
  {
    id: 'tests',
    num: 2,
    title: 'Tests passed',
    expected: 'tests passed, or tracker-closed with landed work (negative verdict requires main verification pass)',
    overridable: true,
  },
  {
    id: 'verification',
    num: 3,
    title: 'Verification green on the branch',
    expected: 'verification passed, or tracker-closed with landed work (negative verdict requires main verification pass)',
    overridable: true,
  },
  { id: 'merged', num: 4, title: 'Merged to main', expected: 'PR merged on the forge (feature or strike head), or branch work contained in main (non-PR landing)', overridable: true },
  {
    id: 'post-merge',
    num: 5,
    title: 'Post-merge lifecycle ran',
    expected: 'agents paused, workspace stack stopped, and verifying-on-main label applied',
    overridable: true,
  },
  {
    id: 'main-verify',
    num: 6,
    title: 'Verified on main',
    expected: 'merged commit verified on main',
    overridable: true,
  },
  {
    id: 'ship',
    num: 7,
    title: 'Version strings propagated',
    expected: 'every declared version_sync.expect path reports the batch version',
    overridable: true,
  },
  {
    id: 'deploy',
    num: 8,
    title: 'Deployed',
    expected: 'live server build includes the merged commit',
    overridable: true,
  },
  {
    id: 'teardown',
    num: 9,
    title: 'Close-out teardown verified',
    expected:
      'workspace removed or kept per close_out.remove_workspace, branches removed or kept per close_out.delete_feature_branch, planning archived, issue closed, and Docker network removed',
    overridable: false,
  },
];

export function dodRowDefinition(id: DodRowId): DodRowDef {
  const row = DOD_ROWS.find(candidate => candidate.id === id);
  if (!row) throw new Error(`Unknown DoD row: ${id}`);
  return row;
}

export function dodRowResult(id: DodRowId, status: DodRowResult['status'], observed: string): DodRowResult {
  const row = dodRowDefinition(id);
  return { id, num: row.num, title: row.title, expected: row.expected, observed, status };
}

/**
 * Row 9's `observed` text. A kept workspace/branch is not a miss — the row stays
 * `pass` — but the text must say what actually happened, not imply removal always
 * occurred (PAN-4283).
 */
export function describeTeardownObserved(
  steps: ReadonlyArray<{ step: string; success: boolean; skipped?: boolean; details?: string[] }>,
  opts: { removeWorkspace: boolean; deleteBranches: boolean }
): string {
  const clauses: string[] = [];
  if (!opts.removeWorkspace) {
    clauses.push('workspace kept (close_out.remove_workspace is off)');
  } else {
    clauses.push(
      steps.some((s) => s.step === 'teardown:work-kept')
        ? 'workspace kept because removing it would lose work'
        : steps.some((s) => s.step === 'teardown:worktree' && s.success && !s.skipped)
          ? 'workspace removed'
          : 'no workspace on disk'
    );
  }
  if (!opts.deleteBranches) {
    clauses.push('feature branch kept (close_out.delete_feature_branch is off)');
  }
  const details = steps.flatMap((s) => s.details ?? []);
  return [...clauses, ...details].join('; ');
}

export function acceptFlagFor(row: DodRowDef): string {
  return `--accept-${row.id}`;
}

export function canAcceptDodMisses(actor: string): boolean {
  return !actor.startsWith('flywheel-');
}

export interface DodAcceptance {
  acceptedRows: ReadonlySet<DodRowId>;
  by: string;
}

/** Which rows a person accepts although they miss. Throws for a row that cannot be accepted, and for the Flywheel. */
export function dodAcceptance(opts: { acceptedRows?: DodRowId[]; acceptedBy?: string }): DodAcceptance {
  const acceptedRows = new Set(opts.acceptedRows ?? []);
  const overridable = new Set(DOD_ROWS.filter(row => row.overridable).map(row => row.id));
  for (const id of acceptedRows) {
    if (!overridable.has(id)) throw new TypeError(`DoD row "${id}" cannot be accepted; valid rows: ${[...overridable].join(', ')}`);
  }
  const by = opts.acceptedBy ?? process.env.OVERDECK_AGENT_ID ?? userInfo().username;
  if (acceptedRows.size > 0 && !canAcceptDodMisses(by)) {
    throw new TypeError('The flywheel orchestrator cannot accept missed Definition-of-Done rows; an operator must apply --accept-<row> overrides.');
  }
  return { acceptedRows, by };
}

/** Marks the accepted misses, and says whether the gate passes. */
export function judgeDodRows(rows: DodRowResult[], { acceptedRows, by }: DodAcceptance, now: () => string): DodGateResult {
  for (const row of rows) {
    if (row.status === 'miss' && acceptedRows.has(row.id)) {
      row.acceptedBy = { flag: acceptFlagFor(dodRowDefinition(row.id)), by, at: now() };
    }
  }
  return {
    rows,
    misses: rows.filter(row => row.status === 'miss').map(row => row.id),
    accepted: rows.filter(row => row.acceptedBy).map(row => row.id),
    passed: rows.every(row => row.status !== 'miss' || Boolean(row.acceptedBy)),
  };
}

export const BRANCH_ABSENT_MERGE_ERROR = 'Feature branch is absent; positive merge evidence is required';

export type DodRowStatus = 'pass' | 'miss' | 'skip';

export interface DodRowResult {
  id: DodRowId;
  num: DodRowDef['num'];
  title: string;
  expected: string;
  observed: string;
  status: DodRowStatus;
  acceptedBy?: {
    flag: string;
    by: string;
    at: string;
  };
}

export interface DodGateResult {
  rows: DodRowResult[];
  passed: boolean;
  misses: DodRowId[];
  accepted: DodRowId[];
  /** PAN-3211: set only for abandoned/residue dispositions, persisted beside the gate rows. */
  disposition?: { reason: string; by: string; kind?: 'abandon' | 'residue' };
}

/**
 * PAN-3211: the gate result for an abandoned disposition — every row skipped
 * with the operator's note, so the durable audit shows the gate was
 * deliberately not evaluated rather than silently green.
 */
export function buildAbandonedDodGate(reason: string, by: string): DodGateResult {
  return {
    rows: DOD_ROWS.map(row => ({
      ...row,
      status: 'skip' as const,
      observed: `gate not evaluated — abandoned disposition recorded by ${by}: ${reason}`,
    })),
    misses: [],
    accepted: [],
    passed: true,
    disposition: { reason, by, kind: 'abandon' },
  };
}

/**
 * PAN-3396: the gate result for a residue disposition — every row skipped
 * with verified evidence of tracker closure and stale PR cleanup, so the
 * durable audit shows the gate was deliberately not evaluated for stale
 * pre-record-era issues with lingering convention PRs/MRs.
 */
export function buildResidueDodGate(reason: string, by: string, evidence: string[]): DodGateResult {
  const evidenceStr = evidence.join('; ');
  return {
    rows: DOD_ROWS.map(row => ({
      ...row,
      status: 'skip' as const,
      observed: `gate not evaluated — residue disposition recorded by ${by}: ${reason}. Verified: ${evidenceStr}`,
    })),
    misses: [],
    accepted: [],
    passed: true,
    disposition: { reason, by, kind: 'residue' },
  };
}
