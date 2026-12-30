/**
 * The review settings of an issue's project (PAN-8154).
 *
 * The dashboard reviews issues of many projects from one working directory, so a review never reads
 * its config from the process cwd. The project file is the one in the registered project folder, not
 * the one in the issue workspace: the workspace holds the branch under review, and its author must
 * not choose the reviewer.
 *
 * `review-agent.ts`, `review-convoy.ts` and `review-budget.ts` import this module, so it imports none
 * of them (`lint:circular`).
 */
import type { EffortLevel, EffortSource } from '@overdeck/contracts';

import { resolveEffort } from '../agents/resolve-effort.js';
import { loadProjectConfigSync, resolveModel, type NormalizedConfig, type ReviewMode } from '../config-yaml.js';
import { issueProjectConfig, issueProjectPath } from '../issue-project-path.js';
import { normalizeModelOverride, requireModelOverride } from '../model-validation.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { ReviewSubRole } from './review-monitor.js';

/** The folder whose project file decides an issue's review; null when no project claims the issue. */
export function reviewProjectDir(issueId: string): string | null {
  // The registered folder first: `issue_routing` can point issueProjectPath at a subfolder.
  return issueProjectConfig(issueId)?.path ?? issueProjectPath(issueId);
}

/** The config that an issue's review runs on. Throws when it is invalid, with the issue and the folder in the text. */
export function issueReviewConfig(issueId: string): NormalizedConfig {
  const projectDir = reviewProjectDir(issueId);
  try {
    return loadProjectConfigSync(projectDir).config;
  } catch (err) {
    const files = projectDir ? `the project file in ${projectDir} over the global config.yaml` : 'the global config.yaml';
    throw new Error(`the review config of ${issueId} (${files}) is invalid: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** Why an issue's review cannot run on its config, or null. Ask before a reviewer is stopped, reserved or started. */
export function reviewConfigError(issueId: string): string | null {
  try {
    issueReviewConfig(issueId);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * The model and effort a reviewer starts with: the parent without `subRole`, else that lane. `model`
 * is a model chosen for this run. The budget reserves and the launch starts what this returns, so the
 * two cannot differ, also for a weighted `roles.review.model` list.
 */
export function reviewerSettings(
  input: { issueId: string; subRole?: ReviewSubRole; model?: string; harness?: RuntimeName },
): { model: string; effort: EffortLevel; effortSource: EffortSource; warning?: string } {
  const { issueId, subRole, harness } = input;
  const config = issueReviewConfig(issueId);
  const model = normalizeModelOverride(input.model)
    ?? requireModelOverride(resolveModel('review', subRole, config, subRole ? undefined : `review:${issueId}`));
  const { effort, source, warning } = resolveEffort({ role: 'review', subRole, issueId, model, harness, config });
  return { model, effort, effortSource: source, warning };
}

/**
 * PAN-3917: the per-issue record override is gone with the record. Review mode
 * is project/global configuration; a one-off run passes its own `reviewMode`
 * to `spawnReviewRoleForIssue`, which applies to that run only. Throws when the
 * config is invalid (`issueReviewConfig`).
 */
export function resolveReviewMode(issueId: string): ReviewMode {
  const configMode = issueReviewConfig(issueId).roles?.review?.mode;
  return configMode === 'full' || configMode === 'none' ? configMode : 'quick';
}

/**
 * Is EXTENDED (convoy) review enabled for this issue?
 *
 * `resolveReviewMode` is the single source of truth: merged project/global
 * config, with quick as the default.
 */
export function isExtendedReviewEnabled(issueId: string): boolean {
  return resolveReviewMode(issueId) === 'full';
}
