/**
 * label-cleanup — Remove workflow labels and apply 'merged' label after merge.
 *
 * Runs as part of postMergeLifecycle (step 3b), independently of close-issue.
 * Labels are cleaned even if the issue close step fails.
 *
 * Removes: in-review, in-progress, merge-agent
 * Adds:    merged (unless `addMergedLabel: false` — an open epic's slice merge, PAN-5279)
 */

import { Effect } from 'effect';
import type { LifecycleContext, StepResult } from './types.js';
import { stepOk, stepSkipped, stepFailed, getLinearApiKey } from './types.js';
import { extractNumber, extractPrefix } from '../issue-id.js';
import { printLines } from '../github-quota/gh-pick.js';
import { runGh } from '../github-quota/run-gh.js';
import { MERGED_LABELS } from './merged-labels.js';
import { githubIssueWriteRefusal } from '../tracker/github-issue-write.js';
import { ticketStatusKeptReason, trackerOwnsStatus } from '../tracker/status-owner.js';

const { name: MERGED_LABEL, color: MERGED_COLOR } = MERGED_LABELS.add;
const LABELS_TO_REMOVE: readonly string[] = MERGED_LABELS.remove;

export interface CleanupMergedLabelsOptions {
  /**
   * PAN-5279: false for an open epic's slice merge. The workflow labels are
   * still removed, but `merged` is not added: the epic did not land.
   */
  readonly addMergedLabel?: boolean;
}

/**
 * Remove workflow labels and apply 'merged' label.
 * Non-fatal: label management failure does not block the merge lifecycle.
 */
export function cleanupMergedLabels(ctx: LifecycleContext, opts: CleanupMergedLabelsOptions = {}): Effect.Effect<StepResult> {
  const addMerged = opts.addMergedLabel !== false;
  return Effect.tryPromise({
    try: () => cleanupMergedLabelsImpl(ctx, addMerged),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('label-cleanup:merged', `Label cleanup failed: ${(err as Error).message}`)),
    ),
  );
}

async function cleanupMergedLabelsImpl(ctx: LifecycleContext, addMerged: boolean): Promise<StepResult> {
  const step = 'label-cleanup:merged';

  if (ctx.github) {
    const refusal = await githubIssueWriteRefusal(ctx.issueId);
    if (refusal) return stepSkipped(step, [refusal]);
    return cleanupLabelsGitHub(ctx, addMerged);
  }

  if (trackerOwnsStatus(ctx.issueId)) {
    return stepSkipped(step, [`Ticket left as it is: ${ticketStatusKeptReason(ctx.issueId)}`]);
  }

  const linearApiKey = await getLinearApiKey();
  if (linearApiKey) {
    return cleanupLabelsLinear(ctx, linearApiKey, addMerged);
  }

  return stepSkipped(step, ['No tracker available for label cleanup']);
}

async function cleanupLabelsGitHub(ctx: LifecycleContext, addMerged: boolean): Promise<StepResult> {
  const step = 'label-cleanup:merged';
  if (!ctx.github) return stepSkipped(step);
  const { owner, repo, number } = ctx.github;

  try {
    const edit = (args: string[]) => runGh(['issue', 'edit', String(number), '--repo', `${owner}/${repo}`, ...args], { caller: 'lifecycle', timeout: 0 });
    // Null when the labels could not be read. Then none is removed: an edit that names a missing label fails as a whole.
    const current = await runGh(
      ['issue', 'view', String(number), '--repo', `${owner}/${repo}`, '--json', 'labels'],
      { caller: 'lifecycle', timeout: 0, pick: (json) => printLines((json as { labels: Array<{ name: string }> }).labels.map((label) => label.name)) },
    ).then(({ stdout }) => stdout.trim().split('\n').filter(Boolean), () => null);
    const labelsToRemove = LABELS_TO_REMOVE.filter((label) => current?.includes(label));
    const addNow = addMerged && !current?.includes(MERGED_LABEL);

    if (addNow) {
      try {
        await runGh(
          ['label', 'create', MERGED_LABEL, '--repo', `${owner}/${repo}`, '--color', MERGED_COLOR, '--description', 'Merged to main', '--force'],
          { caller: 'lifecycle', timeout: 0 },
        );
      } catch {
        // The shell form ended in `|| true`: a failed label create never stopped the edit below.
      }
    }
    // PAN-7381: one edit for everything that changes.
    const changes = [...(addNow ? ['--add-label', MERGED_LABEL] : []), ...labelsToRemove.flatMap((label) => ['--remove-label', label])];
    if (changes.length > 0) await edit(changes);

    const removedDesc = current === null
      ? 'The labels could not be read, so no workflow label was removed'
      : labelsToRemove.length > 0
        ? `Removed: ${labelsToRemove.join(', ')}`
        : 'No workflow labels to remove';

    return stepOk(step, [
      addMerged ? `Applied '${MERGED_LABEL}' label on GitHub #${number}` : `Left '${MERGED_LABEL}' off GitHub #${number} (open epic: a slice merged)`,
      removedDesc,
    ]);
  } catch (err) {
    return stepFailed(step, `Label cleanup failed: ${(err as Error).message}`);
  }
}

async function cleanupLabelsLinear(ctx: LifecycleContext, apiKey: string, addMerged: boolean): Promise<StepResult> {
  const step = 'label-cleanup:merged';
  try {
    const { createLinearClient } = await import('../tracker/linear-client.js');
    const client = createLinearClient(apiKey);

    const issueNum = extractNumber(ctx.issueId);
    const teamKey = extractPrefix(ctx.issueId);
    if (issueNum === null || teamKey === null) {
      return stepFailed(step, `Could not parse issue ID: ${ctx.issueId}`);
    }
    const results = await client.issues({
      filter: {
        number: { eq: issueNum },
        team: { key: { eq: teamKey } },
      },
      first: 1,
    });

    if (results.nodes.length === 0) {
      return stepSkipped(step, ['Issue not found for label cleanup']);
    }

    const issue = results.nodes[0];

    if (!addMerged) {
      // PAN-5279: an open epic's slice merge — strip workflow labels only.
      const existingLabels = await issue.labels();
      const keptIds = existingLabels.nodes.filter(l => !LABELS_TO_REMOVE.includes(l.name)).map(l => l.id);
      if (keptIds.length !== existingLabels.nodes.length) await issue.update({ labelIds: keptIds });
      return stepOk(step, [
        `Left '${MERGED_LABEL}' off Linear ${ctx.issueId} (open epic: a slice merged)`,
        `Removed: ${LABELS_TO_REMOVE.join(', ')}`,
      ]);
    }

    // Find or create merged label
    const labelSearch = await client.issueLabels({ filter: { name: { eq: MERGED_LABEL } } });
    let mergedLabelId: string;
    if (labelSearch.nodes.length > 0) {
      mergedLabelId = labelSearch.nodes[0].id;
    } else {
      const created = await client.createIssueLabel({ name: MERGED_LABEL, color: `#${MERGED_COLOR}` });
      const createdLabel = await created.issueLabel;
      mergedLabelId = createdLabel ? createdLabel.id : '';
    }

    if (mergedLabelId) {
      const existingLabels = await issue.labels();
      // Remove workflow labels, add merged
      const filteredIds = existingLabels.nodes
        .filter(l => !LABELS_TO_REMOVE.includes(l.name))
        .map(l => l.id);
      if (!filteredIds.includes(mergedLabelId)) {
        filteredIds.push(mergedLabelId);
      }
      await issue.update({ labelIds: filteredIds });
    }

    return stepOk(step, [
      `Applied '${MERGED_LABEL}' label on Linear ${ctx.issueId}`,
      `Removed: ${LABELS_TO_REMOVE.join(', ')}`,
    ]);
  } catch (err) {
    return stepFailed(step, `Linear label cleanup failed: ${(err as Error).message}`);
  }
}
