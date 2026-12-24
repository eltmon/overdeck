/**
 * PAN-7128 WI-19: the operator-push facts of the derived issue state.
 *
 * `loadOperatorPushFacts` reads the issue's push policy and, for an
 * operator-push issue, the open wait in its workspace journal. Both loaders in
 * `derived-issue-state.ts` call it. `visibleOperatorPush` applies the drop
 * rules: a `pull-request` wait ends once the issue has a pull request, and a
 * merged pull request or a closed issue ends any wait.
 *
 * Types are structural here, so this module does not import
 * `derived-issue-state.ts` back (`lint:circular` counts type-only imports).
 */
import { existsSync } from 'node:fs';

import type { DerivedOperatorPush } from '@overdeck/contracts';

import { operatorPushCommand, operatorPushFix, readOperatorPushWait, type OperatorPushWait } from '../cloister/operator-push-wait.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { hasLocalPlan, localPlanSpecPath } from '../xbrief/local-plan-store.js';

export interface OperatorPushFacts {
  operatorPush?: DerivedOperatorPush;
  operatorPushPolicy?: true;
}

function toDerived(issueId: string, wait: OperatorPushWait): DerivedOperatorPush {
  return {
    status: wait.status,
    at: wait.at,
    fix: operatorPushFix(issueId, wait),
    repos: wait.repos.map((repo) => ({
      repoKey: repo.repoKey,
      path: repo.dir,
      branch: repo.branch,
      commitCount: repo.commitCount,
      commits: repo.commits,
      pushCommand: operatorPushCommand(repo),
    })),
  };
}

/** The issue's operator-push facts; empty for an ordinary issue. Never throws. */
export function loadOperatorPushFacts(issueId: string, workspacePath: string | null): OperatorPushFacts {
  if (issuePushPolicy(issueId) !== 'operator') return {};
  const wait = workspacePath ? readOperatorPushWait(workspacePath) : null;
  return { operatorPushPolicy: true, ...(wait ? { operatorPush: toDerived(issueId.toUpperCase(), wait) } : {}) };
}

/** The wait the derived state shows, after the drop rules. */
export function visibleOperatorPush(facts: {
  readonly operatorPush?: DerivedOperatorPush;
  readonly pr?: unknown;
  readonly prMerged: boolean;
  readonly issueOpen: boolean | null;
}): DerivedOperatorPush | undefined {
  const wait = facts.operatorPush;
  if (!wait || facts.prMerged || facts.issueOpen === false) return undefined;
  if (wait.status === 'pull-request' && facts.pr) return undefined;
  return wait;
}

/** True when the local plan store holds the issue's approved spec (finalize kept it out of the repository). */
export function localPlanSpecExists(issueId: string): boolean {
  return hasLocalPlan(issueId) && existsSync(localPlanSpecPath(issueId));
}
