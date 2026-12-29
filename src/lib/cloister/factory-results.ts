/**
 * PAN-6515: the acceptance read model for the Work UI.
 *
 * Role: join each scenario-referencing criterion of an issue's plan to the
 * issue's current head and the PAN-6513 receipts permitted for it, and name the
 * result with one of five status words: passed, failed, absent, stale,
 * unavailable. The dashboard renders these words; it never computes them.
 *
 * Join rule (PRD D-2, head first): a criterion's matching receipts are those at
 * the head commit with the criterion's pinned scenario digest; the newest of
 * them decides passed / failed / unavailable. The head is matched before the
 * newest receipt is taken, because a replay of an old commit writes a newer
 * receipt at that old commit and must not hide a current result. A pass at
 * another commit is `stale`; a pass with no known head is `unavailable`
 * (`head-unknown`). So an old green result never displays as current.
 *
 * Head (PRD D-3): the feature workspace's `HEAD`, else the local feature
 * branch, else `origin`'s feature branch, else null. Git runs through an
 * asynchronous `execFile` with a timeout, never `execSync`; the forge is never
 * asked.
 *
 * Permitted receipts (D-4): same project key, same upper-cased issue ID, and a
 * criterion among the plan's scenario references. The plan (D-5) is read with
 * `readIssuePlan`, which also finds the plan of a finished issue, whose
 * workspace directory is gone.
 *
 * Follow-ups (PAN-7865): each criterion lists the messages that sent its failures
 * back, without message or answer text, because this read needs only
 * `read:state`. They are read from their store alone and never change a status.
 * This module never imports `acceptance-follow-up.ts`, which imports it.
 *
 * A disabled project is answered without reading the plan, git or the receipt
 * store. This module does not import PAN-6514's `factory-proof.ts` (D-15).
 */

import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { extractACFromDocument } from '../xbrief/acceptance-criteria.js';
import { collectScenarioRefs } from '../xbrief/factory-cases.js';
import { readIssuePlan } from '../overdeck/issue-documents.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { listFollowUps, type FollowUpAnswer, type FollowUpOutcome, type StoredFollowUp } from './acceptance-follow-up-store.js';
import {
  criterionKey,
  listReceipts,
  type AcceptanceObservation,
  type AcceptanceOutcome,
  type AcceptanceReceipt,
} from './factory-receipts.js';
import { resolveAcceptanceConfig } from './factory-verification.js';

const execFileAsync = promisify(execFile);

export type AcceptanceCriterionStatus = 'passed' | 'failed' | 'absent' | 'stale' | 'unavailable';
export type AcceptanceHeadSource = 'workspace' | 'branch' | 'remote-branch';

export interface AcceptanceHead {
  sha: string;
  source: AcceptanceHeadSource;
}

export interface AcceptanceReceiptSummary {
  evaluationId: string;
  scenarioDigest: string;
  replayOf: string | null;
  commit: string;
  outcome: AcceptanceOutcome;
  reason: string | null;
  detail: string | null;
  observations: AcceptanceObservation[];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  evidence: Array<{ name: string; bytes: number }>;
  dropped: string[];
  /** `scenario`, `baseCommit` and `fixtures` are all non-null. */
  replayable: boolean;
}

/** A follow-up as the Work UI lists it. The message and the answers' text need `read:conversations`. */
export interface FollowUpSummary {
  number: number;
  target: string;
  commit: string;
  evaluationId: string;
  scenarioDigest: string;
  observations: AcceptanceObservation[];
  sentBy: string;
  createdAt: string;
  /** `unknown`: the message may have arrived. */
  delivery: { state: FollowUpOutcome['state'] | 'unknown'; reason: string | null };
  answers: Array<Pick<FollowUpAnswer, 'seq' | 'status' | 'commit' | 'at'>>;
}

/** What the receipts say about one criterion. */
export interface AssessedCriterion {
  itemId: string;
  subItemId: string;
  title: string;
  scenarioId: string;
  status: AcceptanceCriterionStatus;
  /** 'head-unknown' | 'older-commit' | 'scenario-changed' | the receipt's reason | null. */
  reason: string | null;
  receipt: AcceptanceReceiptSummary | null;
  /** All permitted receipts for this criterion (audit history). */
  receiptCount: number;
}

export interface AcceptanceCriterionView extends AssessedCriterion {
  /** Oldest first, for any scenario version and commit. */
  followUps: FollowUpSummary[];
}

export type AcceptanceIssueView =
  | {
      issueId: string;
      status: 'ready';
      head: AcceptanceHead | null;
      criteria: AcceptanceCriterionView[];
      counts: Record<AcceptanceCriterionStatus, number>;
    }
  | { issueId: string; status: 'unavailable'; reason: 'not-in-project' | 'no-plan' | 'plan-unreadable' | 'error' };

export interface AcceptanceProjectView {
  projectKey: string;
  enabled: boolean;
  issues: Record<string, AcceptanceIssueView>;
}

/** One read names at most this many issues (NFR-3). */
export const MAX_ACCEPTANCE_ISSUES = 25;
/** At most this many issue views are built at once (NFR-3). */
export const ACCEPTANCE_READ_CONCURRENCY = 4;

const GIT_TIMEOUT_MS = 10_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export interface AcceptanceViewDeps {
  project(projectKey: string): { path: string; config: ProjectConfig } | null;
  /** `resolveProjectFromIssueSync(id)?.projectKey ?? null`. */
  projectOfIssue(issueId: string): string | null;
  readPlan(projectPath: string, issueId: string): Promise<XBriefDocument | null>;
  /** `git -C <cwd> <args>`; stdout, or null on a non-zero exit. */
  git(cwd: string, args: string[]): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  listReceipts(projectKey: string, issueId: string): Promise<AcceptanceReceipt[]>;
  listFollowUps(projectKey: string, issueId: string): Promise<StoredFollowUp[]>;
}

/** The real reads behind the view; `acceptance-follow-up.ts` judges a result with the same ones. */
export const acceptanceViewDeps: AcceptanceViewDeps = {
  project: (projectKey) => {
    const config = getProjectSync(projectKey);
    return config ? { path: config.path, config } : null;
  },
  projectOfIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  readPlan: async (projectPath, issueId) => (await readIssuePlan(projectPath, issueId))?.doc ?? null,
  git: async (cwd, args) => {
    try {
      return (await execFileAsync('git', ['-C', cwd, ...args], { env: await hostGitEnv(cwd), encoding: 'utf8', timeout: GIT_TIMEOUT_MS })).stdout;
    } catch {
      return null;
    }
  },
  exists: async (path) => {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  },
  listReceipts,
  listFollowUps,
};

function withDefaults(deps?: Partial<AcceptanceViewDeps>): AcceptanceViewDeps {
  return { ...acceptanceViewDeps, ...deps };
}

function finishedAtMs(receipt: AcceptanceReceipt): number {
  const ms = Date.parse(receipt.finishedAt);
  return Number.isFinite(ms) ? ms : 0;
}

function newestFirst(receipts: readonly AcceptanceReceipt[]): AcceptanceReceipt[] {
  return [...receipts].sort((a, b) => finishedAtMs(b) - finishedAtMs(a));
}

/** The receipt fields the UI shows. Pure. */
export function summarizeReceipt(receipt: AcceptanceReceipt): AcceptanceReceiptSummary {
  return {
    evaluationId: receipt.evaluationId,
    scenarioDigest: receipt.scenarioDigest,
    replayOf: receipt.replayOf ?? null,
    commit: receipt.commit,
    outcome: receipt.outcome,
    reason: receipt.reason ?? null,
    detail: receipt.detail ?? null,
    observations: receipt.observations.map(({ name, expected, actual, passed }) => ({ name, expected, actual, passed })),
    startedAt: receipt.startedAt,
    finishedAt: receipt.finishedAt,
    durationMs: receipt.evaluator.durationMs,
    evidence: receipt.evidence.files.map(({ name, bytes }) => ({ name, bytes })),
    dropped: [...receipt.evidence.dropped],
    replayable: receipt.scenario !== null && receipt.baseCommit !== null && receipt.fixtures !== null,
  };
}

function summarizeFollowUp({ record, outcome, answers }: StoredFollowUp): FollowUpSummary {
  const { number, target, commit, evaluationId, scenarioDigest, observations, sentBy, createdAt } = record;
  return {
    number, target, commit, evaluationId, scenarioDigest, observations, sentBy, createdAt,
    delivery: { state: outcome?.state ?? 'unknown', reason: outcome?.reason ?? null },
    answers: answers.map((answer) => ({ seq: answer.seq, status: answer.status, commit: answer.commit, at: answer.at })),
  };
}

/** The D-2 join for one criterion. Pure; `receipts` of other criteria are ignored. */
export function assessCriterion(input: {
  ref: { itemId: string; subItemId: string; scenarioId: string; digest: string };
  title: string;
  receipts: readonly AcceptanceReceipt[];
  head: AcceptanceHead | null;
}): AssessedCriterion {
  const { ref, title, head } = input;
  const own = newestFirst(
    input.receipts.filter((r) => r.criterion.itemId === ref.itemId && r.criterion.subItemId === ref.subItemId),
  );
  const view = (status: AcceptanceCriterionStatus, reason: string | null, receipt: AcceptanceReceipt | null): AssessedCriterion => ({
    itemId: ref.itemId,
    subItemId: ref.subItemId,
    title,
    scenarioId: ref.scenarioId,
    status,
    reason,
    receipt: receipt ? summarizeReceipt(receipt) : null,
    receiptCount: own.length,
  });

  if (own.length === 0) return view('absent', null, null);
  if (head === null) return view('unavailable', 'head-unknown', own[0]);

  const atHead = own.filter((r) => r.commit === head.sha);
  const match = atHead.find((r) => r.scenarioDigest === ref.digest);
  if (match) {
    if (match.outcome === 'pass') return view('passed', null, match);
    if (match.outcome === 'fail') return view('failed', null, match);
    return view('unavailable', match.reason ?? null, match);
  }
  return view('stale', atHead.length > 0 ? 'scenario-changed' : 'older-commit', own[0]);
}

function asSha(output: string | null): string | null {
  const sha = output?.trim() ?? '';
  return SHA_PATTERN.test(sha) ? sha : null;
}

/** D-3: workspace HEAD, then the local feature branch, then origin's feature branch, else null. */
export async function resolveAcceptanceHead(
  projectPath: string,
  issueId: string,
  deps?: Partial<AcceptanceViewDeps>,
): Promise<AcceptanceHead | null> {
  const d = withDefaults(deps);
  const lower = issueId.toLowerCase();
  const workspacePath = join(projectPath, 'workspaces', `feature-${lower}`);
  if (await d.exists(workspacePath)) {
    const sha = asSha(await d.git(workspacePath, ['rev-parse', 'HEAD']));
    if (sha) return { sha, source: 'workspace' };
  }
  const branch = asSha(await d.git(projectPath, ['rev-parse', '--verify', '--quiet', `refs/heads/feature/${lower}^{commit}`]));
  if (branch) return { sha: branch, source: 'branch' };
  const remote = asSha(
    await d.git(projectPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/feature/${lower}^{commit}`]),
  );
  if (remote) return { sha: remote, source: 'remote-branch' };
  return null;
}

function emptyCounts(): Record<AcceptanceCriterionStatus, number> {
  return { passed: 0, failed: 0, absent: 0, stale: 0, unavailable: 0 };
}

/** One issue's view: D-4 project check, D-5 plan, D-3 head, D-4 receipts, D-2 join per criterion. */
export async function buildIssueAcceptanceView(
  projectKey: string,
  projectPath: string,
  issueId: string,
  deps?: Partial<AcceptanceViewDeps>,
): Promise<AcceptanceIssueView> {
  const d = withDefaults(deps);
  const id = issueId.toUpperCase();
  try {
    if (d.projectOfIssue(id) !== projectKey) return { issueId: id, status: 'unavailable', reason: 'not-in-project' };

    let doc: XBriefDocument | null;
    try {
      doc = await d.readPlan(projectPath, id);
    } catch {
      return { issueId: id, status: 'unavailable', reason: 'plan-unreadable' };
    }
    if (!doc) return { issueId: id, status: 'unavailable', reason: 'no-plan' };

    const refs = collectScenarioRefs(doc);
    const titles = new Map(extractACFromDocument(doc).map((ac) => [criterionKey(ac), ac.title]));
    const refKeys = new Set(refs.map((r) => criterionKey(r)));
    const head = await resolveAcceptanceHead(projectPath, id, d);
    const receipts = (await d.listReceipts(projectKey, id)).filter(
      (r) => r.projectKey === projectKey && r.issueId.toUpperCase() === id && refKeys.has(criterionKey(r.criterion)),
    );

    // A store that cannot be read hides the follow-ups, never the results.
    const followUps = await d.listFollowUps(projectKey, id).catch(() => [] as StoredFollowUp[]);

    const counts = emptyCounts();
    const criteria = refs.map((r) => {
      const criterion = assessCriterion({
        ref: { itemId: r.itemId, subItemId: r.subItemId, scenarioId: r.ref.id, digest: r.ref.digest ?? '' },
        title: titles.get(criterionKey(r)) || r.subItemId,
        receipts,
        head,
      });
      counts[criterion.status] += 1;
      const key = criterionKey(r);
      return { ...criterion, followUps: followUps.filter(({ record }) => criterionKey(record.criterion) === key).map(summarizeFollowUp) };
    });
    return { issueId: id, status: 'ready', head, criteria, counts };
  } catch {
    // Never log the error: it may carry receipt or plan content (NFR-4).
    return { issueId: id, status: 'unavailable', reason: 'error' };
  }
}

/**
 * The project-scoped read (D-1). Null for an unknown project. A disabled project
 * is answered before any plan, git or receipt-store read (D-9). Duplicate IDs
 * collapse; at most {@link MAX_ACCEPTANCE_ISSUES} are built, {@link ACCEPTANCE_READ_CONCURRENCY} at a time.
 */
export async function buildProjectAcceptanceView(
  projectKey: string,
  issueIds: readonly string[],
  deps?: Partial<AcceptanceViewDeps>,
): Promise<AcceptanceProjectView | null> {
  const d = withDefaults(deps);
  const project = d.project(projectKey);
  if (!project) return null;
  if (!resolveAcceptanceConfig(project.config).enabled) return { projectKey, enabled: false, issues: {} };

  const ids = [...new Set(issueIds.map((id) => id.toUpperCase()))].slice(0, MAX_ACCEPTANCE_ISSUES);
  const issues: Record<string, AcceptanceIssueView> = {};
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < ids.length) {
      const id = ids[next++];
      issues[id] = await buildIssueAcceptanceView(projectKey, project.path, id, d);
    }
  };
  await Promise.all(Array.from({ length: Math.min(ACCEPTANCE_READ_CONCURRENCY, ids.length) }, worker));
  // Report issues in request order, not completion order.
  return { projectKey, enabled: true, issues: Object.fromEntries(ids.map((id) => [id, issues[id]])) };
}
