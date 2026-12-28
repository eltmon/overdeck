/**
 * Whether a merged issue needs a person (PAN-7712): its close-out is held by
 * something only a person can change, or the deployment that would make it live
 * failed. A change that only waits for its deployment needs nobody.
 */
import type { IssueNeed } from '../../../lib/overdeck/conversation-issue-need.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { currentDeployProjection } from './deploy-progress.js';
import { getSharedIssueService } from './issue-service-singleton.js';

export function issueNeed(issueId: string): IssueNeed | null {
  const closeOut = getSharedIssueService().getDerivedState(issueId)?.closeOut;
  if (closeOut?.needsYou) {
    const reason = closeOut.reason ?? 'something holds it';
    return { issueId, text: `${issueId} does not close by itself: ${reason}.`, details: closeOut.details ?? reason };
  }
  if (closeOut?.status !== 'not-live') return null;
  const projectKey = resolveProjectFromIssueSync(issueId)?.projectKey;
  const deploy = projectKey ? currentDeployProjection()[projectKey] : undefined;
  if (deploy?.phase !== 'failed') return null;
  const text = `${issueId} is merged, but its deployment failed.`;
  return { issueId, text, details: deploy.error ?? closeOut.details ?? text };
}
