/**
 * PAN-6230 FR-2: `pan project rename-key <old> <new>` moves every store keyed
 * by a project's registration key, in this order: overdeck.db + projects.yaml
 * (one transaction, NFR-2), the memory home, then the other Overdeck-home
 * stores. A dry run, or a plan with refusals, returns the plan and writes
 * nothing. A failure after the first step stops and names the steps still to
 * run; re-running the same command finishes them (resume mode: every step is
 * idempotent). Docs: docs/WORKSPACES-AND-PROJECTS.md "Renaming a project key".
 */
import { getOverdeckHome } from '../../paths.js';
import { memoryRenameStep } from '../../memory/project-key-rename.js';
import { DB_RENAME_STEP_NAME, dbRenameStep } from '../../overdeck/project-key-rename.js';
import { overdeckFileSteps } from './overdeck-files.js';
import { planProjectKeyRename, type RenameKeyPlan } from './plan.js';
import { registryRewrite } from './registry.js';
import { ProjectKeyRenameError, type RenameKeyStep } from './types.js';

export { ProjectKeyRenameError } from './types.js';
export type { RenameKeyPlan } from './plan.js';

export interface RenameProjectKeyOptions {
  dryRun: boolean;
  overdeckHome?: string;
  /** True when a dashboard answers on this machine (see PlanProjectKeyRenameOptions). */
  dashboardAnswers: () => Promise<boolean>;
  /** Test seam: the steps to run instead of the real stores. */
  steps?: readonly RenameKeyStep[];
}

export interface RenameProjectKeyResult {
  plan: RenameKeyPlan;
  /** False for a dry run or a refused plan. */
  applied: boolean;
  /** Step names that ran to completion. */
  completed: string[];
  /** Set when a step failed after an earlier one committed. */
  failure?: { step: string; message: string; remaining: string[] };
}

/** The overdeck.db + projects.yaml step, with the YAML rewrite bound to each call's context. */
function dbAndRegistryStep(): RenameKeyStep {
  return {
    name: DB_RENAME_STEP_NAME,
    preflight: (ctx) => dbRenameStep(registryRewrite(ctx)).preflight(ctx),
    apply: (ctx) => dbRenameStep(registryRewrite(ctx)).apply(ctx),
  };
}

export function defaultRenameKeySteps(): RenameKeyStep[] {
  return [dbAndRegistryStep(), memoryRenameStep(), ...overdeckFileSteps()];
}

export async function renameProjectKey(
  oldKey: string,
  newKey: string,
  opts: RenameProjectKeyOptions,
): Promise<RenameProjectKeyResult> {
  const steps = opts.steps ?? defaultRenameKeySteps();
  const plan = await planProjectKeyRename(oldKey, newKey, {
    dryRun: opts.dryRun,
    steps,
    overdeckHome: opts.overdeckHome ?? getOverdeckHome(),
    dashboardAnswers: opts.dashboardAnswers,
  });
  if (opts.dryRun || plan.refusals.length > 0) return { plan, applied: false, completed: [] };

  const completed: string[] = [];
  for (const [index, step] of steps.entries()) {
    try {
      await step.apply(plan.ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Nothing committed yet: the first step rolls back its own transaction.
      if (index === 0) throw new ProjectKeyRenameError('step-failed', `${step.name}: ${message}`);
      return { plan, applied: true, completed, failure: { step: step.name, message, remaining: steps.slice(index).map((s) => s.name) } };
    }
    completed.push(step.name);
  }
  return { plan, applied: true, completed };
}
