/**
 * What a wait of an epic still waits for (PAN-7138).
 *
 * "Merged" comes from the stored snapshot. "Deployed" is true when the operator
 * said so, or when the current deployment of every configured environment
 * contains the merge commit. That check runs `git fetch`, so a read never waits
 * for it: `peek` answers what is known and checks in the background, one check
 * per project at a time. A rejected check keeps the last answer. "Every
 * environment contains it" is final until the server restarts.
 */
import type { EpicPullRequestPreview, EpicWait, EpicWaitStatus } from '@overdeck/contracts';

import { createPromiseConcurrencyLimiter } from '../../../lib/concurrency.js';
import { resolveProjectForRepo } from '../../../lib/ci/project-ci-observation.js';
import { parsePullRequestRefText } from '../../../lib/epics/pull-request-ref.js';
import type { StoredEpicItem, StoredSnapshot } from '../../../lib/overdeck/epic-items.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { releaseStatusForCommit, type CommitReleaseStatus } from './factory-release.js';

const PROOF_HOLD_MS = 60_000;

export type DeployProof = 'deployed' | 'not-deployed' | 'not-visible' | 'checking';

export interface DeployProofDeps {
  now: () => number;
  projectForRepository: (repository: string) => { projectKey: string } | null;
  environmentsOf: (projectKey: string, mergeCommit: string) => Promise<ReadonlyArray<Pick<CommitReleaseStatus, 'contained'>>>;
}

const liveDeps: DeployProofDeps = {
  now: () => Date.now(),
  projectForRepository: (repository) => resolveProjectForRepo(repository),
  environmentsOf: (projectKey, mergeCommit) => releaseStatusForCommit(projectKey, mergeCommit),
};

export interface DeployProofs {
  /** Whether the merge commit is deployed, as far as known now. */
  peek(ref: string, mergeCommit: string | null): DeployProof;
}

function proofOf(environments: ReadonlyArray<Pick<CommitReleaseStatus, 'contained'>>): DeployProof {
  if (environments.some(({ contained }) => contained === false)) return 'not-deployed';
  return environments.length > 0 && environments.every(({ contained }) => contained) ? 'deployed' : 'not-visible';
}

export function createDeployProofs(overrides: Partial<DeployProofDeps> = {}): DeployProofs {
  const deps = { ...liveDeps, ...overrides };
  const held = new Map<string, { proof: DeployProof; checking: boolean; checkedAt: number | null }>();
  const limiters = new Map<string, ReturnType<typeof createPromiseConcurrencyLimiter>>();

  return {
    peek(ref, mergeCommit) {
      const pullRequest = parsePullRequestRefText(ref);
      if (!mergeCommit || pullRequest?.host !== 'github.com') return 'not-visible';
      const project = deps.projectForRepository(pullRequest.repository);
      if (!project) return 'not-visible';

      const id = `${project.projectKey} ${mergeCommit}`;
      const entry = held.get(id) ?? { proof: 'checking' as const, checking: false, checkedAt: null };
      held.set(id, entry);
      const isFresh = entry.checkedAt !== null && deps.now() - entry.checkedAt < PROOF_HOLD_MS;
      if (entry.proof === 'deployed' || entry.checking || isFresh) return entry.proof;

      const limit = limiters.get(project.projectKey) ?? createPromiseConcurrencyLimiter(1);
      limiters.set(project.projectKey, limit);
      entry.checking = true;
      void limit(() => deps.environmentsOf(project.projectKey, mergeCommit))
        .then((environments) => { entry.proof = proofOf(environments); })
        .catch((error: unknown) => {
          console.warn(`[epic-waits] the deploy of ${ref} could not be checked: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          entry.checking = false;
          entry.checkedAt = deps.now();
        });
      return entry.proof;
    },
  };
}

/** A pull request as the table holds it; `unknown` without a snapshot. */
export function pullRequestPreview(ref: string, snapshot: StoredSnapshot | null): EpicPullRequestPreview {
  const { url, repository, number } = parsePullRequestRefText(ref)!;
  return {
    url, repository, number,
    title: snapshot?.title || null,
    author: snapshot?.author ?? null,
    state: snapshot?.state ?? 'unknown',
    isDraft: snapshot?.isDraft ?? false,
    headRef: snapshot?.headBranch ?? null,
    stale: snapshot?.stale === true,
  };
}

const ANY_TICKET_KEY = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9_]*-\d+(?!\d)/g;

/** The first key in the title, then in the branch, that belongs to a registered project. */
export function ticketNamedBy(
  snapshot: Pick<StoredSnapshot, 'title' | 'headBranch'> | null,
  isRegistered: (key: string) => boolean = (key) => resolveProjectFromIssueSync(key) !== null,
): string | null {
  const keys = [snapshot?.title, snapshot?.headBranch].flatMap((text) => text?.match(ANY_TICKET_KEY) ?? []);
  return keys.map((key) => key.toUpperCase()).find(isRegistered) ?? null;
}

const DEPLOY_STATUS: Record<DeployProof, { status: EpicWaitStatus; statusText: string; done: boolean }> = {
  deployed: { status: 'deployed', statusText: 'Deployed', done: true },
  'not-deployed': { status: 'not-deployed', statusText: 'Merged, not deployed yet', done: false },
  checking: { status: 'not-deployed', statusText: 'Merged, checking the deploy', done: false },
  'not-visible': { status: 'deploy-not-visible', statusText: 'Merged, deploy not visible', done: false },
};

function waitStatus(item: StoredEpicItem, ref: string, proofs: DeployProofs): Pick<EpicWait, 'status' | 'statusText' | 'done'> {
  if (item.until === 'deployed' && item.confirmedAt) return { status: 'deployed', statusText: 'Deployed, confirmed by you', done: true };
  switch (item.snapshot?.state) {
    case undefined: return { status: 'unknown', statusText: 'Not read yet', done: false };
    case 'open': return { status: 'open', statusText: 'Still open', done: false };
    case 'closed': return { status: 'closed', statusText: 'Closed without merging', done: false };
    case 'merged': return item.until === 'deployed'
      ? DEPLOY_STATUS[proofs.peek(ref, item.mergeCommit)]
      : { status: 'merged', statusText: 'Merged', done: true };
  }
}

/** One `wait` row as an epic shows it. */
export function describeWait(
  item: StoredEpicItem,
  proofs: DeployProofs,
  ticketOf: (ref: string, snapshot: StoredSnapshot | null) => string | null,
): EpicWait {
  const ref = item.target!;
  return {
    id: item.id,
    waitingUrl: parsePullRequestRefText(item.subject)!.url,
    pullRequest: pullRequestPreview(ref, item.snapshot),
    ticket: ticketOf(ref, item.snapshot),
    until: item.until!,
    confirmedAt: item.confirmedAt,
    ...waitStatus(item, ref, proofs),
  };
}
