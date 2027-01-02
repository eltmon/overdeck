/**
 * Merge-train entry point (PAN-1691, PAN-1696).
 *
 * Called once per merge from `postMergeLifecycle` (merge-agent.ts), which every
 * merge door reaches (PAN-4801), after a feature lands on main. The global
 * `merge_train.enabled` flag switches it on. A new installation starts with it on
 * (PAN-8474); without a stored value it is off, and then this does nothing. A project can only opt out (`merge_train: disabled`).
 *
 * The real git/spawn deps are lazy-loaded only when the flag is on, so importing
 * this module (and unit-testing the gating) stays light and never pulls in the
 * agent-spawn machinery.
 */
import { isMergeTrainEnabledForProject } from '../overdeck/merge-sync.js';
import { isShutdownDrainingSync } from '../shutdown/drain-record.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { excludedAsSpanning } from '../workspace-manager/spanning-exclusion.js';
import { reconcileStaleSiblings, type ReconcileDeps, type SiblingOutcome } from './merge-train-reconciler.js';
import { projectStaysLocal } from '../projects/stays-local.js';

export interface RunMergeTrainOptions {
  /** Override the flag check (tests). Defaults to checking the per-project override or global flag. */
  enabled?: () => boolean;
  /** Inject reconcile deps (tests). Defaults to the real git/spawn wiring. */
  deps?: ReconcileDeps;
}

/**
 * Run the merge-train reconciler for the issue that just merged. No-op (returns
 * `[]`) when the merge-train flag is off, which is also its value when nothing is stored. Respects per-project
 * overrides in projects.yaml.
 */
export async function runMergeTrainReconcile(
  mergedIssueId: string,
  opts: RunMergeTrainOptions = {},
): Promise<SiblingOutcome[]> {
  if (isShutdownDrainingSync()) return []; // PAN-5342: no train work while draining
  const enabledCheck = opts.enabled ?? (() => {
    const resolved = resolveProjectFromIssueSync(mergedIssueId);
    // Fail closed: if project resolution fails, return false (don't mutate git).
    // This prevents unrecognized issue IDs from triggering cross-project rebase.
    if (!resolved) return false;

    const config = getProjectSync(resolved.projectKey);
    // Also fail closed if project config lookup fails
    if (!config) return false;

    // PAN-8021: the train rebases and pushes the branches of open pull requests, and this project has none.
    return !projectStaysLocal(config) && isMergeTrainEnabledForProject(config);
  });

  if (!enabledCheck()) return [];

  const realDeps = opts.deps ?? (await import('./merge-train-deps.js')).buildRealReconcileDeps();
  // PAN-6944: a spanning sibling is never rebased, re-verified or handed a resolver; its merge set owns it.
  const deps: ReconcileDeps = { ...realDeps, getReadySiblings: async (id) => (await realDeps.getReadySiblings(id)).filter((s) => !excludedAsSpanning(s)) };
  const outcomes = await reconcileStaleSiblings(mergedIssueId, deps);
  // PAN-4801: logged on every enabled run, including one with no siblings, so
  // the log tells a run that found nothing from a run that never happened.
  const detail = outcomes.map((o) => `${o.issueId}=${o.result}`).join(', ');
  console.log(`[merge-train] reconciled ${outcomes.length} sibling(s) after ${mergedIssueId}${detail ? `: ${detail}` : ''}`);
  return outcomes;
}
