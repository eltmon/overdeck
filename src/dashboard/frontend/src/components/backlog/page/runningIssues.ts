/**
 * PAN-6396: every running issue shows in the pipeline lanes.
 *
 * The lanes list the project's features (`/api/issues/resource-allocated`).
 * Until the server's first scan of the project after a restart ends, that list
 * has only the issues with a live agent (PAN-7251), and a failed read leaves it
 * empty. The live issue states already know what is
 * running, and the backlog leaves those issues out because of them. This adds
 * an entry for each one that has no feature, so no issue falls between the two.
 * Pure.
 */
import type { DerivedIssueState } from '../../../types';
import { bucketFeaturePhase, type BucketedFeature } from '../../CommandDeck/pipeline-helpers';
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode';
import { pickupStageFor } from '../pickupStatus';

export interface RunningIssuesInput {
  derivedById: Readonly<Record<string, DerivedIssueState>>;
  /** Whether the issue belongs to the page's project. */
  belongs: (issueId: string) => boolean;
  titleOf: (issueId: string) => string | undefined;
  projectName: string;
}

export function withRunningIssues(entries: readonly BucketedFeature[], input: RunningIssuesInput): BucketedFeature[] {
  const listed = new Set(entries.map((entry) => entry.feature.issueId.toUpperCase()));
  const added: BucketedFeature[] = [];
  for (const derived of Object.values(input.derivedById)) {
    const id = derived.issueId.toUpperCase();
    if (listed.has(id) || pickupStageFor(derived.state) !== 'picked-up' || !input.belongs(derived.issueId)) continue;
    listed.add(id);
    const feature: ProjectFeature = {
      issueId: derived.issueId,
      title: input.titleOf(derived.issueId) ?? derived.issueId,
      projectName: input.projectName,
      branch: derived.branch?.name ?? '',
      status: 'idle',
      stateLabel: '',
      state: derived.state,
      agentStatus: null,
      hasPlanning: false,
      hasPrd: false,
      hasState: false,
      isShadow: false,
    };
    added.push({ feature, derived, phase: bucketFeaturePhase(feature, derived) });
  }
  return [...entries, ...added];
}
