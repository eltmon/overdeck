/**
 * PAN-6944: release prerequisites — proof that a producer project published an exact git tag on
 * a commit that contains the producer issue's merge, and the consumer's pinned receipt of it.
 *
 * Ownership. This module owns the evidence read (`readReleaseEvidence`) and the consumer's release
 * receipt (`pinReleaseReceipt`, `readPinnedReceipt`). Book eligibility, dispatch and the
 * book-read cache call it; nothing else decides whether a release prerequisite holds.
 *
 * What counts as evidence. Every read is live: the producer's merged pull request comes from the
 * forge (the merge-set link when one is stored, else the PR from `feature/<issue>` into the
 * producer's target branch), and the tag comes from the producer's registered origin. Only
 * `refs/tags/<tag>` is read, the exact ref is fetched without updating local tags, the fetched
 * object must equal the one origin advertised, and the producer's merge commit must be an ancestor
 * of (or equal to) the commit the tag names. A spanning producer must have merged in every member.
 * It avoids `git fetch --porcelain` (git 2.41), so hosts with older git read evidence too.
 *
 * Failure behavior. The read never throws for an expected condition; it returns one of four states:
 *   - `waiting`: nothing is wrong yet (the producer has not merged, is parked, or the tag is absent);
 *   - `refused`: the evidence exists but must not be trusted (a local-only tag, a tag that does not
 *     contain the merge, a tag that moved after a receipt pinned it, a fork or wrong-target PR, a
 *     missing merge commit, an unsupported producer layout, missing history);
 *   - `error` (retryable): the forge or the remote could not be read;
 *   - `satisfied`: the tag object and commit IDs.
 * A pinned receipt can only add a refusal (the journal is writable by the work agent, so it is
 * never authority): a satisfied answer always comes from the live check.
 *
 * Receipts are appended to the consumer home workspace's pipeline journal as `release.accepted`.
 * Pinning is idempotent, refuses to replace a different pin without explicit re-verification,
 * and fails loudly when the home worktree does not exist or the entry does not read back.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import type { ReleasePrereq } from '@overdeck/contracts';

import { getAgentState } from '../agents/agent-state-read.js';
import { activeOrderBookIndex, type ActiveBookEntry, type ActiveOrderBookIndex } from '../cloister/flywheel.js';
import { appendPipelineEntry, tryReadPipelineJournal } from '../cloister/pipeline-journal.js';
import type { ForgeType } from '../forge.js';
import { getForgeAdapter } from '../forge.js';
import { getMergeSet } from '../merge-set.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { getProjectSync } from '../projects.js';
import { workspacePathForIssue } from '../workspace/stack-idle-config.js';
import { originMatchesRepository } from '../workspace-manager/issue-members.js';
import { evaluateOrderDispatchEligibility, releasePrereqKey, type OrderReleaseState } from './eligibility.js';
import { checkOpenPrerequisites, type PrerequisiteCheckDeps } from './prerequisite-check.js';
import {
  computeBookProgress,
  liveOrderIssueLookup,
  lookUpOrderIssues,
  orderIssueLanding,
  orderIssueStoreStatus,
  readSpanningLandings,
  releasesDependents,
} from './resolver.js';
import type { OrderIssueLookup, SpanningLandings } from './types.js';
import { throughGitDoor } from '../network/git-network.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;

/** One verified release: the tag object origin advertised and the commit it names. */
export interface ReleaseEvidence {
  project: string;
  issue: string;
  tag: string;
  object: string;
  commit: string;
}

/** Appendix B: the consumer's pinned record of the releases it consumed. */
export interface ReleaseReceipt {
  version: 1;
  issue: string;
  itemId?: string;
  revision: string;
  evidence: ReleaseEvidence[];
  notifiedSession?: string;
}

export type ReleaseEvidenceResult =
  | { state: 'satisfied'; evidence: ReleaseEvidence }
  | { state: 'waiting'; reason: string }
  | { state: 'refused'; reason: string }
  | { state: 'error'; retryable: true; reason: string };

/** One repository the producer issue must have merged in. */
export interface ProducerRepo {
  key: string;
  repoPath: string;
  forge: ForgeType;
  sourceBranch: string;
  targetBranch: string;
  /** Forge slug (`owner/repo`) for the lookup, when the project declares one. */
  repository?: string;
  /** The member's recorded identity (members layout); its origin must still match it. */
  recordedIdentity?: string;
  artifactUrl?: string;
  artifactId?: string;
}

export interface MergedPr {
  url?: string;
  id?: string;
  mergeCommit?: string;
  baseRefName?: string;
  isCrossRepository?: boolean;
}

export interface GitResult { stdout: string }

export interface ReleaseEvidenceDeps {
  /** Async argv git in `cwd`; rejects with an error carrying `code` and `stderr` on a non-zero exit. */
  git(args: readonly string[], cwd: string): Promise<GitResult>;
  /** The merged PR for one producer repository, or null when none has merged. Throws when unreadable. */
  findMergedPr(repo: ProducerRepo): Promise<MergedPr | null>;
  /** Every repository the producer issue must merge in, home first. Throws on bad registry or membership data. */
  producerRepos(issue: string): ProducerRepo[] | null;
}

export interface ReadReleaseEvidenceOptions {
  /** The producer carries the parked label (from book progress). A parked producer never satisfies a wait. */
  producerParked?: boolean;
  /** The evidence a consumer receipt already pinned for this prerequisite. */
  pinned?: ReleaseEvidence;
  /** PAN-8202: change nothing in the producer's checkout. A tag object that is not there yet is an `error`. */
  noFetch?: boolean;
}

function errorText(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr.trim() : err instanceof Error ? err.message : String(err);
  return text.split('\n').filter(Boolean).slice(-2).join(' ');
}

function exitCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
}

const defaultGit: ReleaseEvidenceDeps['git'] = async (args, cwd) => {
  const run = () => execFileAsync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const { stdout } = await (args[0] === 'fetch' || args[0] === 'ls-remote' ? throughGitDoor(cwd, args, run) : run());
  return { stdout };
};

/** The forge slug a registered project declares: `github_repo` or `gitlab_repo`. */
function forgeSlug(project: string): string | undefined {
  const config = getProjectSync(project);
  return config?.github_repo || config?.gitlab_repo || undefined;
}

function defaultProducerRepos(issue: string): ProducerRepo[] | null {
  const repos = resolveProjectReposForIssue(issue);
  if (!repos || repos.length === 0) return null;
  const set = getMergeSet(issue);
  return repos.filter((repo) => repo.required).map((repo) => {
    const link = set?.repos.find((candidate) => candidate.repoKey === repo.repoKey);
    const repository = repo.layout === 'members' ? forgeSlug(repo.repoKey) : forgeSlug(repo.projectKey);
    return {
      key: repo.repoKey,
      repoPath: repo.repoPath,
      forge: repo.forge,
      sourceBranch: repo.sourceBranch,
      targetBranch: repo.targetBranch,
      ...(repository ? { repository } : {}),
      ...(repo.repository ? { recordedIdentity: repo.repository } : {}),
      ...(link?.artifactUrl ? { artifactUrl: link.artifactUrl } : {}),
      ...(link?.artifactId ? { artifactId: link.artifactId } : {}),
    };
  });
}

/**
 * The forge's merged PR for one producer repository. An exact link that the forge answers without a
 * merge commit (the GitHub App path) is completed by the branch lookup, accepting only the same PR.
 */
async function defaultFindMergedPr(repo: ProducerRepo): Promise<MergedPr | null> {
  const adapter = getForgeAdapter(repo.forge);
  const base = {
    sourceBranch: repo.sourceBranch,
    targetBranch: repo.targetBranch,
    cwd: repo.repoPath,
    ...(repo.repository ? { repository: repo.repository } : {}),
  };
  const linked = repo.artifactUrl || repo.artifactId;
  let hit = await adapter.findMergedArtifact({
    ...base,
    ...(repo.artifactUrl ? { artifactUrl: repo.artifactUrl } : {}),
    ...(repo.artifactId ? { artifactId: repo.artifactId } : {}),
  });
  if (hit && !hit.mergeCommitOid && linked) {
    const byBranch = await adapter.findMergedArtifact(base);
    if (byBranch && byBranch.id === hit.id) hit = { ...hit, ...byBranch };
  }
  if (!hit) return null;
  return {
    ...(hit.url ? { url: hit.url } : {}),
    ...(hit.id ? { id: hit.id } : {}),
    ...(hit.mergeCommitOid ? { mergeCommit: hit.mergeCommitOid } : {}),
    ...(hit.baseRefName ? { baseRefName: hit.baseRefName } : {}),
    ...(hit.isCrossRepository !== undefined ? { isCrossRepository: hit.isCrossRepository } : {}),
  };
}

export const defaultReleaseEvidenceDeps: ReleaseEvidenceDeps = {
  git: defaultGit,
  findMergedPr: defaultFindMergedPr,
  producerRepos: defaultProducerRepos,
};

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const GLOB_RE = /[*?[\]\\\s~^:]/;

/** Exact tag syntax: no globs, no `refs/` prefix, no ranges; git check-ref-format decides the rest. */
async function invalidTagReason(tag: string, cwd: string, git: ReleaseEvidenceDeps['git']): Promise<string | null> {
  if (!tag || GLOB_RE.test(tag) || tag.startsWith('refs/') || tag.startsWith('-')) {
    return `"${tag}" is not an exact git tag name`;
  }
  try {
    await git(['check-ref-format', `refs/tags/${tag}`], cwd);
    return null;
  } catch (err) {
    // Exit 1 is git's verdict on the name; anything else (a missing checkout) is not.
    if (exitCode(err) === 1) return `"${tag}" is not a valid git tag name`;
    throw err;
  }
}

function label(prereq: ReleasePrereq): string {
  return `${prereq.project} tag ${prereq.tag}`;
}

/** The exact `refs/tags/<tag>` and `refs/tags/<tag>^{}` lines of `git ls-remote` output (its patterns are tail globs). */
function parseAdvertisement(stdout: string, tag: string): { object?: string; peeled?: string } {
  const ref = `refs/tags/${tag}`;
  const out: { object?: string; peeled?: string } = {};
  for (const line of stdout.split('\n')) {
    const [sha, name] = line.trim().split(/\s+/);
    if (!sha || !SHA_RE.test(sha)) continue;
    if (name === ref) out.object = sha;
    else if (name === `${ref}^{}`) out.peeled = sha;
  }
  return out;
}

async function producerMergeCommit(
  prereq: ReleasePrereq,
  deps: ReleaseEvidenceDeps,
): Promise<{ repo: ProducerRepo; mergeCommit: string } | Exclude<ReleaseEvidenceResult, { state: 'satisfied' }>> {
  let repos: ProducerRepo[] | null;
  try {
    repos = deps.producerRepos(prereq.issue);
  } catch (err) {
    return { state: 'refused', reason: `Cannot resolve where ${prereq.issue} merges: ${errorText(err)}` };
  }
  if (!repos || repos.length === 0) {
    return { state: 'refused', reason: `${prereq.issue} does not belong to a registered project` };
  }
  const target = repos.find((repo) => repo.key === prereq.project);
  if (!target) {
    return { state: 'refused', reason: `${prereq.issue} does not change registered project ${prereq.project} as a single repository, so it cannot release ${label(prereq)}` };
  }

  let merged = 0;
  let targetMerge: string | undefined;
  for (const repo of repos) {
    let pr: MergedPr | null;
    try {
      pr = await deps.findMergedPr(repo);
    } catch (err) {
      return { state: 'error', retryable: true, reason: `Cannot read the merged PR of ${prereq.issue} in ${repo.key}: ${errorText(err)}` };
    }
    if (!pr) continue;
    const link = pr.url ?? pr.id ?? 'no link';
    if (pr.isCrossRepository === true) {
      return { state: 'refused', reason: `The merged PR of ${prereq.issue} in ${repo.key} (${link}) comes from a fork` };
    }
    if (pr.baseRefName !== undefined && pr.baseRefName !== repo.targetBranch) {
      return { state: 'refused', reason: `The merged PR of ${prereq.issue} in ${repo.key} (${link}) targets ${pr.baseRefName}, not ${repo.targetBranch}` };
    }
    if (repo === target) {
      if (!pr.mergeCommit || !SHA_RE.test(pr.mergeCommit)) {
        return { state: 'refused', reason: `The forge reports no merge commit for the merged PR of ${prereq.issue} in ${repo.key} (${link})` };
      }
      targetMerge = pr.mergeCommit;
    }
    merged += 1;
  }
  if (merged < repos.length || !targetMerge) {
    const progress = repos.length > 1 ? ` (${merged} of ${repos.length} PRs merged)` : '';
    return { state: 'waiting', reason: `Waiting for ${prereq.issue} to merge${progress} before ${label(prereq)} can count` };
  }
  return { repo: target, mergeCommit: targetMerge };
}

/**
 * Whether `prereq` holds right now: `project` published exactly `refs/tags/<tag>` on its registered
 * origin, on a commit that contains the merge of `issue`. Never throws for an expected condition.
 */
export async function readReleaseEvidence(
  prereq: ReleasePrereq,
  options: ReadReleaseEvidenceOptions = {},
  deps: ReleaseEvidenceDeps = defaultReleaseEvidenceDeps,
): Promise<ReleaseEvidenceResult> {
  if (options.producerParked) {
    return { state: 'waiting', reason: `${prereq.issue} is parked, so ${label(prereq)} cannot count until it is unparked` };
  }
  const producer = await producerMergeCommit(prereq, deps);
  if ('state' in producer) return producer;
  const { repo, mergeCommit } = producer;
  const cwd = repo.repoPath;
  const ref = `refs/tags/${prereq.tag}`;
  const tagName = label(prereq);

  let invalid: string | null;
  try {
    invalid = await invalidTagReason(prereq.tag, cwd, deps.git);
  } catch (err) {
    return { state: 'refused', reason: `Cannot run git in ${prereq.project}'s registered checkout ${cwd}: ${errorText(err)}` };
  }
  if (invalid) return { state: 'refused', reason: `${invalid} for ${prereq.project}` };

  if (repo.recordedIdentity) {
    try {
      const url = (await deps.git(['remote', 'get-url', 'origin'], cwd)).stdout.trim();
      if (!originMatchesRepository(url, repo.recordedIdentity)) {
        return { state: 'refused', reason: `${prereq.project}'s registered checkout points at ${url}, not the recorded ${repo.recordedIdentity}` };
      }
    } catch (err) {
      return { state: 'refused', reason: `Cannot read the origin of ${prereq.project}'s registered checkout: ${errorText(err)}` };
    }
  }

  const advertise = async () => parseAdvertisement((await deps.git(['ls-remote', 'origin', ref, `${ref}^{}`], cwd)).stdout, prereq.tag);
  let advertised: { object?: string; peeled?: string };
  try {
    advertised = await advertise();
  } catch (err) {
    return { state: 'error', retryable: true, reason: `Cannot read ${tagName} from origin: ${errorText(err)}` };
  }
  if (!advertised.object) {
    const local = await deps.git(['rev-parse', '-q', '--verify', ref], cwd).then(() => true, () => false);
    if (local) {
      return { state: 'refused', reason: `${tagName} exists only in the local checkout, not on origin; push it to origin` };
    }
    return { state: 'waiting', reason: `Waiting for ${tagName}` };
  }
  const object = advertised.object;
  const advertisedCommit = advertised.peeled ?? object;

  if (options.pinned && options.pinned.object !== object) {
    return {
      state: 'refused',
      reason: `${tagName} moved from ${options.pinned.object} to ${object} after it was accepted; re-verify it explicitly`,
    };
  }

  try {
    const shallow = (await deps.git(['rev-parse', '--is-shallow-repository'], cwd)).stdout.trim();
    if (shallow === 'true') {
      return { state: 'refused', reason: `${prereq.project}'s registered checkout is shallow, so it is missing the history needed to check ${tagName}` };
    }
  } catch (err) {
    return { state: 'error', retryable: true, reason: `Cannot inspect ${prereq.project}'s registered checkout: ${errorText(err)}` };
  }

  // Fetch the exact ref with no destination and `--no-tags`, so no local tag changes. The shared
  // FETCH_HEAD is never read (a concurrent fetch may rewrite it): the advertised object must now be
  // present, and origin must still advertise it after the fetch.
  let after: { object?: string; peeled?: string };
  try {
    if (!options.noFetch) await deps.git(['fetch', '--no-tags', 'origin', ref], cwd);
    after = await advertise();
  } catch (err) {
    return { state: 'error', retryable: true, reason: `Cannot fetch ${tagName} from origin: ${errorText(err)}` };
  }
  if (after.object !== object) {
    return { state: 'error', retryable: true, reason: `${tagName} changed on origin while it was read (advertised ${object}, then ${after.object ?? 'nothing'})` };
  }
  const fetched = await deps.git(['cat-file', '-e', object], cwd).then(() => true, () => false);
  if (!fetched && options.noFetch) {
    return { state: 'error', retryable: true, reason: `${tagName} is on origin but not in ${prereq.project}'s registered checkout, and a dry run fetches nothing; the real start fetches and checks it` };
  }
  if (!fetched) {
    return { state: 'error', retryable: true, reason: `Fetching ${tagName} did not bring its object ${object} into ${prereq.project}'s registered checkout` };
  }

  let commit: string;
  try {
    commit = (await deps.git(['rev-parse', '--verify', `${object}^{commit}`], cwd)).stdout.trim();
  } catch (err) {
    return { state: 'refused', reason: `${tagName} does not name a commit: ${errorText(err)}` };
  }
  if (commit !== advertisedCommit) {
    return { state: 'refused', reason: `${tagName} names ${commit} locally but origin advertises ${advertisedCommit}` };
  }
  if (options.pinned && options.pinned.commit !== commit) {
    return { state: 'refused', reason: `${tagName} now names ${commit}, not the accepted ${options.pinned.commit}; re-verify it explicitly` };
  }

  const notContained: ReleaseEvidenceResult = {
    state: 'refused',
    reason: `Tag does not contain the merged commit ${mergeCommit}: ${tagName} names ${commit}, which does not include the merge of ${prereq.issue}`,
  };
  const present = await deps.git(['cat-file', '-e', `${mergeCommit}^{commit}`], cwd).then(() => true, () => false);
  if (!present) return notContained;
  try {
    await deps.git(['merge-base', '--is-ancestor', mergeCommit, commit], cwd);
  } catch (err) {
    if (exitCode(err) === 1) return notContained;
    return { state: 'refused', reason: `Cannot compare ${tagName} with the merged commit ${mergeCommit}: ${errorText(err)}` };
  }
  return { state: 'satisfied', evidence: { project: prereq.project, issue: prereq.issue, tag: prereq.tag, object, commit } };
}

// ─── receipts ────────────────────────────────────────────────────────────────

export const RELEASE_RECEIPT_ENTRY = 'release.accepted' as const;

export interface ReleaseReceiptDeps {
  /** The consumer's home workspace path, or null when it cannot be resolved. */
  workspacePath(issueId: string): string | null;
}

const defaultReceiptDeps: ReleaseReceiptDeps = { workspacePath: workspacePathForIssue };

export interface ReleaseReceiptKey {
  itemId?: string;
  revision: string;
  prereqs: readonly ReleasePrereq[];
}

/** The journal key: issue, item ID, revision and the normalized (deduplicated, sorted) prerequisite list. */
export function releaseReceiptKey(issue: string, key: ReleaseReceiptKey): string {
  const triples = [...new Set(key.prereqs.map((p) => `${p.project}:${p.issue.toUpperCase()}:${p.tag}`))].sort();
  return JSON.stringify([issue.toUpperCase(), key.itemId ?? null, key.revision, triples]);
}

function receiptKeyOf(receipt: ReleaseReceipt): string {
  return releaseReceiptKey(receipt.issue, {
    ...(receipt.itemId !== undefined ? { itemId: receipt.itemId } : {}),
    revision: receipt.revision,
    prereqs: receipt.evidence,
  });
}

function sameEvidence(a: readonly ReleaseEvidence[], b: readonly ReleaseEvidence[]): boolean {
  const norm = (list: readonly ReleaseEvidence[]) =>
    list.map((e) => `${e.project}:${e.issue.toUpperCase()}:${e.tag}:${e.object}:${e.commit}`).sort().join('\n');
  return norm(a) === norm(b);
}

/** Same evidence and same delivery: pinning it again records nothing new. */
function sameReceipt(a: ReleaseReceipt, b: ReleaseReceipt): boolean {
  return sameEvidence(a.evidence, b.evidence) && a.notifiedSession === b.notifiedSession;
}

function homeWorkspace(consumerIssue: string, deps: ReleaseReceiptDeps): string {
  const path = deps.workspacePath(consumerIssue);
  if (!path || !existsSync(path)) {
    throw new Error(`Cannot pin the release receipt for ${consumerIssue}: its home worktree does not exist yet`);
  }
  return path;
}

function latestReceipt(workspacePath: string, consumerIssue: string, key: string): ReleaseReceipt | null {
  const entries = tryReadPipelineJournal(workspacePath);
  if (entries === null) throw new Error(`Cannot read the pipeline journal of ${consumerIssue} in ${workspacePath}`);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== RELEASE_RECEIPT_ENTRY || entry.data?.key !== key) continue;
    const receipt = entry.data?.receipt as ReleaseReceipt | undefined;
    if (receipt && receipt.version === 1 && Array.isArray(receipt.evidence)) return receipt;
  }
  return null;
}

/**
 * The latest receipt pinned for this key, or null when none was pinned. Throws when the journal
 * cannot be read, so a caller fails closed rather than treating an unreadable pin as none.
 */
export function readPinnedReceipt(
  consumerIssue: string,
  key: ReleaseReceiptKey,
  deps: ReleaseReceiptDeps = defaultReceiptDeps,
): ReleaseReceipt | null {
  const path = deps.workspacePath(consumerIssue);
  if (!path || !existsSync(path)) return null;
  return latestReceipt(path, consumerIssue, releaseReceiptKey(consumerIssue, key));
}

/** The evidence `receipt` pinned for one prerequisite. */
export function pinnedEvidenceFor(receipt: ReleaseReceipt | null, prereq: ReleasePrereq): ReleaseEvidence | undefined {
  return receipt?.evidence.find((e) => e.project === prereq.project
    && e.issue.toUpperCase() === prereq.issue.toUpperCase() && e.tag === prereq.tag);
}

/**
 * Pin `receipt` in the consumer home's pipeline journal and return the pinned receipt. Idempotent:
 * an identical pin (same evidence and `notifiedSession`) appends nothing. The same evidence with a
 * new `notifiedSession` appends the delivery. Different evidence for the same key is refused unless
 * the caller re-verified explicitly (`reverify`). Throws when the home worktree is missing or the entry does not
 * read back, so control is never handed to a worker without a pinned receipt.
 */
export function pinReleaseReceipt(
  consumerIssue: string,
  receipt: ReleaseReceipt,
  options: { reverify?: boolean } = {},
  deps: ReleaseReceiptDeps = defaultReceiptDeps,
): ReleaseReceipt {
  if (receipt.issue.toUpperCase() !== consumerIssue.toUpperCase()) {
    throw new Error(`Release receipt for ${receipt.issue} cannot be pinned on ${consumerIssue}`);
  }
  const path = homeWorkspace(consumerIssue, deps);
  const key = receiptKeyOf(receipt);
  const existing = latestReceipt(path, consumerIssue, key);
  if (existing && sameReceipt(existing, receipt)) return existing;
  if (existing && !sameEvidence(existing.evidence, receipt.evidence) && !options.reverify) {
    throw new Error(`${consumerIssue} already pinned different release evidence for this plan revision; re-verify it explicitly`);
  }
  appendPipelineEntry(path, {
    type: RELEASE_RECEIPT_ENTRY,
    issueId: consumerIssue,
    source: 'release-prereqs',
    data: { key, receipt },
  });
  const pinned = latestReceipt(path, consumerIssue, key);
  if (!pinned || !sameReceipt(pinned, receipt)) {
    throw new Error(`The release receipt for ${consumerIssue} did not reach its pipeline journal in ${path}`);
  }
  return pinned;
}

// ─── the start door ──────────────────────────────────────────────────────────

/** A start refused because the order book that holds the issue does not release it yet. */
export class BookStartRefusedError extends Error {
  readonly code = 'book-start-refused' as const;
  constructor(readonly issueId: string, readonly reason: string) {
    super(reason);
    this.name = 'BookStartRefusedError';
  }
}

export interface BookStartDeps {
  /** The current book of every book owner; defaults to a fresh `activeOrderBookIndex()`. */
  index?: () => Promise<ActiveOrderBookIndex>;
  /** Issue states; defaults to the shared issue store, which must be loaded in this process. */
  issueLookup?: OrderIssueLookup;
  /** Asks the tracker for issues the store does not hold; defaults to `lookUpOrderIssues`. */
  backfill?: (issueIds: readonly string[]) => Promise<void>;
  /**
   * Loads the shared issue store when this process has not (a one-shot CLI passes
   * `ensureOrderIssueStore`). Called only for an issue a book on disk holds. Without it, a process
   * with no store refuses a held issue rather than read every prerequisite as open.
   */
  prepareIssueStore?: () => Promise<void>;
  readEvidence?: (prereq: ReleasePrereq, options: ReadReleaseEvidenceOptions) => Promise<ReleaseEvidenceResult>;
  /** Whether a work agent was already launched for the issue (its relaunch is not a new start). */
  started?: (issueId: string) => boolean;
  /** Where book-level release receipts are read and pinned; defaults to the issue's home workspace. */
  receipts?: ReleaseReceiptDeps;
  /** Merge proofs of tracker-closed spanning issues; defaults to `readSpanningLandings`. */
  readLandings?: (issueIds: readonly string[], lookup: OrderIssueLookup) => Promise<SpanningLandings>;
  /** PAN-7353: the live merge read of an open prerequisite; defaults to `readMergeLanding`. */
  readMerge?: PrerequisiteCheckDeps['readMerge'];
  /** PAN-7353: the live tracker read of an open prerequisite; defaults to the issue's tracker. */
  readIssue?: PrerequisiteCheckDeps['readIssue'];
  /** PAN-8314: the landing of a merged prerequisite; defaults to `readBlockerLandings`. */
  blockerLandings?: PrerequisiteCheckDeps['blockerLandings'];
  /** PAN-8314: whether the merge alone releases; defaults to `releasesOnMerge` (GitLab). */
  releasesOnMerge?: PrerequisiteCheckDeps['releasesOnMerge'];
}

function defaultStarted(issueId: string): boolean {
  return getAgentState(`agent-${issueId.toLowerCase()}`) !== null;
}

async function releaseStatesFor(
  prereqs: readonly ReleasePrereq[],
  parked: (issue: string) => boolean,
  read: NonNullable<BookStartDeps['readEvidence']>,
): Promise<Map<string, OrderReleaseState>> {
  const states = new Map<string, OrderReleaseState>();
  await Promise.all(prereqs.map(async (prereq) => {
    const result = await read(prereq, { producerParked: parked(prereq.issue) })
      .catch((error: unknown): ReleaseEvidenceResult => ({ state: 'error', retryable: true, reason: errorText(error) }));
    states.set(releasePrereqKey(prereq), result);
  }));
  return states;
}

type HolderRead = { refusal: string } | { holder: ActiveBookEntry | null };

function holderOf(id: string, index: ActiveOrderBookIndex): HolderRead {
  if (index.unreadable.length > 0) {
    const owners = index.unreadable.map((entry) => `${entry.owner} (${entry.reason})`).join(', ');
    return { refusal: `Cannot start ${id}: the order books of ${owners} cannot be read, so it is unknown whether a book holds it. Repair or remove the unreadable book under that project's .pan/orders/ (pan orders list --project <key> shows it), then start again.` };
  }
  const holders = index.byIssue.get(id) ?? [];
  if (holders.length > 1) {
    return { refusal: `Cannot start ${id}: more than one active order book holds it (${holders.map((h) => `${h.owner}/${h.book.id}`).join(', ')}). Remove it from all but one book.` };
  }
  return { holder: holders[0] ?? null };
}

/**
 * PAN-6944: why the order book that holds `issueId` refuses to start it now, or null when it may start.
 *
 * The start door for `pan start`, `POST /api/agents`, the autonomous work decision and every
 * `spawnRun` of a plan or work agent. It finds the one current book that holds the qualified issue
 * across every book owner, recomputes that book's progress from fresh issue states, reads fresh
 * release evidence and asks `evaluateOrderDispatchEligibility`. The book decides when the issue
 * starts, because its items build on each other. Starting it anyway (`--off-book`, `--force`) is not built yet.
 *
 * PAN-7353: every prerequisite the issue cache calls open is read live from its tracker, and an
 * ordinary one that is still open releases the item when it is merged, nothing else of it is open and
 * a green main has the merge ({@link checkOpenPrerequisites}). The refusal says what is missing.
 *
 * - An issue that no current book holds passes; so does one whose work agent was already launched
 *   (a relaunch keeps the lane it holds and is not a new start).
 * - Lane capacity is not checked here: no reliable in-flight read exists outside the dashboard, and the
 *   Flywheel's pickup already enforces it. The issue therefore never counts against its own slot.
 * - Unreadable books, an issue state that cannot be read (after one tracker lookup), unreadable
 *   evidence and a duplicate holder refuse (fail closed), each with a "cannot read" reason.
 * - For `plan` a PRD re-verification does not refuse: planning is how it gets done.
 * - `readOnly` (`pan start --dry-run`, PAN-8202) fetches no tag and pins no receipt.
 * Never throws.
 */
export async function bookStartRefusal(
  issueId: string,
  options: { role?: 'plan' | 'work'; readOnly?: boolean } = {},
  deps: BookStartDeps = {},
): Promise<string | null> {
  const id = issueId.trim().toUpperCase();
  try {
    if ((deps.started ?? defaultStarted)(id)) return null;
    const readIndex = deps.index ?? (() => activeOrderBookIndex());
    const storeLoaded = (): boolean => deps.issueLookup !== undefined || orderIssueStoreStatus().started;
    let read = holderOf(id, await readIndex());
    if ('refusal' in read) return read.refusal;
    if (!read.holder) return null;
    if (!storeLoaded() && deps.prepareIssueStore) {
      await deps.prepareIssueStore().catch(() => undefined);
      // Without the store, finished books never read as finished; read the index again with it.
      if (storeLoaded() && !deps.index) {
        read = holderOf(id, await readIndex());
        if ('refusal' in read) return read.refusal;
        if (!read.holder) return null;
      }
    }
    const { owner, book, item } = read.holder;
    if (!storeLoaded()) {
      return `Cannot start ${id}: the issue states order book ${book.id} of ${owner} needs cannot be read in this process.`;
    }
    const lookup = deps.issueLookup ?? liveOrderIssueLookup;
    const needed = [...new Set([...item.prereqs, ...(item.releasePrereqs ?? []).map((p) => p.issue)].map((issue) => issue.toUpperCase()))];
    if (!deps.issueLookup && needed.length > 0) await (deps.backfill ?? ((ids) => lookUpOrderIssues(ids, { lane: 'foreground' })))(needed);
    const state = lookup(needed);
    const unknown = needed.filter((issue) => !state.has(issue));
    if (unknown.length > 0) {
      return `Cannot start ${id}: the state of ${unknown.join(', ')} cannot be read, so order book ${book.id} of ${owner} cannot release it.`;
    }
    // The cache may be behind the tracker and the forge; read every prerequisite it calls open.
    const check = await checkOpenPrerequisites(item.prereqs, state, {
      readMerge: deps.readMerge, readIssue: deps.readIssue, blockerLandings: deps.blockerLandings, releasesOnMerge: deps.releasesOnMerge,
    });
    const fresh: OrderIssueLookup = (ids) => {
      const rows = new Map(lookup(ids));
      for (const issue of ids) {
        const row = check.states.get(issue.toUpperCase());
        if (row) rows.set(issue.toUpperCase(), row);
      }
      return rows;
    };
    const freshState = fresh(needed);
    // A tracker-closed spanning issue lands only with its full merge proof, in the book and as a prerequisite.
    const spanning = await (deps.readLandings ?? readSpanningLandings)([...book.items.map((entry) => entry.issue), ...needed], fresh);
    const landings: SpanningLandings = new Map([...check.landings, ...spanning]);
    const progress = computeBookProgress(book, fresh, landings);
    const parked = (issue: string): boolean => freshState.get(issue.toUpperCase())?.parked ?? false;
    const prerequisiteStates = new Map([...freshState].map(([issue, entry]) => [issue, orderIssueLanding(issue, entry, landings)] as const));
    const waits = new Map(check.waits);
    for (const prereq of item.prereqs) {
      if (prerequisiteStates.get(prereq.toUpperCase())?.incomplete) {
        waits.set(prereq.toUpperCase(), 'is closed, but not every pull request of its member projects is merged');
      }
    }
    // A book wait is pinned on the consumer's first work start (below); a tag that moved since then refuses.
    const bookReceipt = bookReceiptKey(owner, book.id, item.releasePrereqs ?? []);
    const pinned = bookReceipt ? readPinnedReceipt(id, bookReceipt, deps.receipts) : null;
    const readEvidence = deps.readEvidence ?? ((prereq, opts) => readReleaseEvidence(prereq, opts));
    const releaseStates = await releaseStatesFor(item.releasePrereqs ?? [], parked, (prereq, opts) => {
      const pin = pinnedEvidenceFor(pinned, prereq);
      return readEvidence(prereq, { ...opts, ...(pin ? { pinned: pin } : {}), ...(options.readOnly ? { noFetch: true } : {}) });
    });
    const eligibility = evaluateOrderDispatchEligibility({
      book,
      progress,
      issueId: id,
      inFlightIssues: new Set(),
      prerequisiteTerminal: new Map([...prerequisiteStates].map(([issue, landing]) => [issue, releasesDependents(landing)])),
      prerequisiteWaits: waits,
      releaseStates,
    });
    if (eligibility.eligible) {
      if (bookReceipt && options.role !== 'plan' && !options.readOnly) pinBookReceipt(id, bookReceipt, releaseStates, deps.receipts);
      return null;
    }
    if (options.role === 'plan' && eligibility.code === 'reverify-required') return null;
    return `${eligibility.message ?? `Order book ${book.id} holds ${id}.`} (order book ${book.id} of ${owner})`;
  } catch (error) {
    return `Cannot start ${id}: its order-book eligibility cannot be read: ${errorText(error)}`;
  }
}

/** The receipt key of a book-level release wait (no item ID), or null when the item has none. */
function bookReceiptKey(owner: string, bookId: string, prereqs: readonly ReleasePrereq[]): ReleaseReceiptKey | null {
  return prereqs.length > 0 ? { revision: `book:${owner}/${bookId}`, prereqs } : null;
}

/**
 * Pin the verified evidence of a book-level wait in the consumer's receipt once its home worktree
 * exists (the `spawnRun` admission, before control reaches the worker). Before the worktree exists
 * (`pan start` before setup) there is nothing to pin yet. A pin failure throws, so the start refuses.
 */
function pinBookReceipt(
  issueId: string,
  key: ReleaseReceiptKey,
  states: ReadonlyMap<string, OrderReleaseState>,
  receiptDeps: ReleaseReceiptDeps = defaultReceiptDeps,
): void {
  const home = receiptDeps.workspacePath(issueId);
  if (!home || !existsSync(home)) return;
  const evidence = [...states.values()].flatMap((entry) => ('evidence' in entry && entry.evidence ? [entry.evidence as ReleaseEvidence] : []));
  if (evidence.length !== key.prereqs.length) return;
  pinReleaseReceipt(issueId, { version: 1, issue: issueId, revision: key.revision, evidence }, {}, receiptDeps);
}

/** Throws `BookStartRefusedError` when the book that holds `issueId` refuses to start it now. */
export async function assertBookStartAllowed(
  issueId: string,
  options: { role?: 'plan' | 'work' } = {},
  deps: BookStartDeps = {},
): Promise<void> {
  const reason = await bookStartRefusal(issueId, options, deps);
  if (reason) throw new BookStartRefusedError(issueId.trim().toUpperCase(), reason);
}
