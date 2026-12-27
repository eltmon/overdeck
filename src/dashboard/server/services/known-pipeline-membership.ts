/**
 * PAN-7462: whether an issue is in the pipeline, as far as the dashboard holds
 * it now. It never asks a tracker, a forge or git.
 *
 * Null: not known. That is so until the first gather of the project after a
 * start, for a project without a tracker, and for an issue of no project.
 */
import type { KnownIssueState } from '../../../lib/cloister/issue-state-index.js';
import { resolveProjectForIssue } from '../../../lib/overdeck/issue-projects.js';
import { readPipelineMembershipSnapshotsForProjects } from './pipeline-membership.js';

/** `state`: what the issue service holds of the issue now. */
export function knownPipelineMembership(rawIssueId: string, state: KnownIssueState | undefined): boolean | null {
  const issueId = rawIssueId.toUpperCase();
  const project = resolveProjectForIssue(issueId);
  if (!project) return null;
  const memberships = readPipelineMembershipSnapshotsForProjects([project])[0]?.memberships;
  if (!memberships) return null;
  const membership = memberships.find((candidate) => candidate.issueId.toUpperCase() === issueId);
  if (!membership?.inPipeline) return false;
  // The snapshot can be some minutes old. An issue that closed since is in the pipeline only through an open pull request.
  return state !== 'closed' || membership.lenses.L1_openPr;
}
