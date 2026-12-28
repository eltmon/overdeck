/**
 * Shared IssueDataService singleton — used by read model (bootstrap),
 * route handlers (force-refresh, diagnostics), and event emission.
 */
import { IssueDataService } from './issue-data-service.js';
import { CacheService } from './cache-service.js';
import { setKnownClosedStore } from '../../../lib/known-closed-issues.js';
import { setOpenIssueListStore } from '../../../lib/open-issue-list.js';
import { setHeldIssueReader, setIssueStatesReader, setPipelineMembershipReader, type HeldIssue } from '../../../lib/cloister/issue-state-index.js';
import { setKeptListStore } from './resource-kept-list.js';
import { registerCachedIssueTitleResolver, issueTitleFromService } from './cached-issue-title.js';

/** PAN-7711: title and close time of a held issue, backfilled rows included. A cancelled Linear issue has no `completedAt`. */
function heldIssue(issueId: string): HeldIssue | null {
  const row = getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true })
    .find((issue) => String(issue?.identifier ?? '').toUpperCase() === issueId);
  if (!row) return null;
  const closed = getSharedIssueService().issueStates([issueId], { heldOnly: true }).get(issueId) === 'closed';
  return { title: row.title ?? null, closedAt: closed ? row.completedAt ?? row.updatedAt ?? null : null };
}

let _service: IssueDataService | null = null;
let _startPromise: Promise<void> | null = null;

export function getSharedIssueService(): IssueDataService {
  if (!_service) {
    const cache = new CacheService();
    setKeptListStore(cache); // PAN-7251
    setKnownClosedStore(cache);
    setOpenIssueListStore(cache);
    _service = new IssueDataService(cache);
  }
  return _service;
}

export function startSharedIssueService(options?: { skipPolling?: boolean }): Promise<void> {
  if (_startPromise) return _startPromise;
  registerCachedIssueTitleResolver(issueTitleFromService(getSharedIssueService()));
  setIssueStatesReader((issueIds, options) => getSharedIssueService().issueStates(issueIds, options));
  setHeldIssueReader(heldIssue);
  setPipelineMembershipReader(async (issueId) => (await import('./known-pipeline-membership.js'))
    .knownPipelineMembership(issueId, getSharedIssueService().issueStates([issueId], { heldOnly: true }).get(issueId)));
  _startPromise = getSharedIssueService().start(options).catch((err: unknown) => {
    console.error('[issue-service-singleton] start failed:', err);
  });
  return _startPromise;
}

export function isSharedIssueServiceStarted(): boolean {
  return _startPromise !== null;
}
