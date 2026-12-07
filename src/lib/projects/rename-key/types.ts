/**
 * PAN-6230 FR-2: the shapes `pan project rename-key` plans and applies. Each
 * store keyed by a project's registration key is one RenameKeyStep.
 */

export interface RenameKeyContext {
  oldKey: string;
  newKey: string;
  /** The Overdeck home every step builds its paths from (never an import-time constant). */
  overdeckHome: string;
  /** True when an earlier run renamed the registry entry and this run finishes the remaining steps. */
  resume: boolean;
}

export interface RenameKeyStepPreflight {
  step: string;
  /** How many rows, files or directories the step would move or rewrite. */
  count: number;
  detail?: string;
  /** One line per item the step reports but does not count, such as a stale lock it will remove. */
  notes?: string[];
  /** Why the step cannot run; any refusal stops the whole rename before a write. */
  refusal?: string;
}

export interface RenameKeyStep {
  readonly name: string;
  /** Read-only: counts what would move and refuses on a conflict. Never creates or opens a store for writing. */
  preflight(ctx: RenameKeyContext): Promise<RenameKeyStepPreflight>;
  /** Idempotent: a second run after success changes nothing. */
  apply(ctx: RenameKeyContext): Promise<void>;
}

export type ProjectKeyRenameReason = 'not-found' | 'invalid' | 'conflict' | 'dashboard-running' | 'busy' | 'step-failed';

export class ProjectKeyRenameError extends Error {
  constructor(readonly reason: ProjectKeyRenameReason, message: string) {
    super(message);
    this.name = 'ProjectKeyRenameError';
  }
}
