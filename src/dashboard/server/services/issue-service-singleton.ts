/**
 * Shared IssueDataService singleton — used by read model (bootstrap),
 * route handlers (force-refresh, diagnostics), and event emission.
 */
import { IssueDataService } from './issue-data-service.js';
import { CacheService } from './cache-service.js';
import { setKnownClosedStore } from '../../../lib/known-closed-issues.js';
import { setOpenIssueListStore } from '../../../lib/open-issue-list.js';
import { KeptAnswers } from '../../../lib/kept-answers.js';
import { keepMembershipAnswers } from '../../../lib/pipeline-membership-local.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { setIssueStatesReader } from '../../../lib/cloister/issue-state-index.js';
import { setKeptListStore } from './resource-kept-list.js';
import { registerCachedIssueTitleResolver, issueTitleFromService } from './cached-issue-title.js';

let _service: IssueDataService | null = null;
let _startPromise: Promise<void> | null = null;

export function getSharedIssueService(): IssueDataService {
  if (!_service) {
    const cache = new CacheService();
    setKeptListStore(cache); // PAN-7251
    setKnownClosedStore(cache);
    setOpenIssueListStore(cache);
    if (!isPeerDashboardProcess()) keepMembershipAnswers(new KeptAnswers('membership')); // PAN-7419: a peer shares the home
    _service = new IssueDataService(cache);
  }
  return _service;
}

export function startSharedIssueService(options?: { skipPolling?: boolean }): Promise<void> {
  if (_startPromise) return _startPromise;
  registerCachedIssueTitleResolver(issueTitleFromService(getSharedIssueService()));
  setIssueStatesReader((issueIds) => getSharedIssueService().issueStates(issueIds));
  _startPromise = getSharedIssueService().start(options).catch((err: unknown) => {
    console.error('[issue-service-singleton] start failed:', err);
  });
  return _startPromise;
}

export function isSharedIssueServiceStarted(): boolean {
  return _startPromise !== null;
}
