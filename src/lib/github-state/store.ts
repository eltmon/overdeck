/**
 * PAN-6698 WI-13: pull request state of every tracked GitHub repository, in
 * memory, written by webhook payloads, the pulse and the reader's conditional
 * REST reads. A derived cache, never authority: nothing that gates a merge or a
 * verdict reads it. What was saved before a restart is never put in here (`saved.ts`).
 *
 * Deliveries are not ordered and a REST answer can be older than a webhook, so
 * facts with an older `updated_at` are dropped. Check runs are kept per commit,
 * because they can arrive before the push that makes the commit a PR's head.
 */
import { EventEmitter } from 'node:events';

import type { PullRequestKey, PullRequestSnapshot } from '@overdeck/contracts';

import { isAdvisoryCheckName } from '../advisory-checks.js';
import { checksState, type CheckRow } from '../ci/checks-rule.js';
import { toReviewState } from '../overdeck/derived-issue-state.js';
import type { CheckRunRecord, PrFacts, PrRecord, StatusRecord } from './types.js';

/** A merged or closed PR is kept this long. */
export const FINISHED_PR_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_PR_RECORDS = 2_000;
/** Commits whose checks are kept, beyond those at the head of an open PR. */
const MAX_LOOSE_COMMITS = 300;

interface CommitChecks {
  /** By suite and name: a re-run replaces its predecessor, as in GitHub's own rollup. */
  runs: Map<string, CheckRunRecord & { recordedAt: number }>;
  statuses: Map<string, StatusRecord & { recordedAt: number }>;
  /** False while checks that ran before this process listened may be missing. */
  complete: boolean;
  readAt: number | null;
  eventAt: number | null;
}

const parseMs = (iso: string): number => Date.parse(iso) || 0;

export function prStateKey(repository: string, number: number): string {
  return `pr:github.com/${repository.toLowerCase()}#${number}`;
}

export class GitHubStateStore {
  readonly #prs = new Map<string, Map<number, PrRecord>>();
  readonly #commits = new Map<string, CommitChecks>();
  readonly #seeded = new Set<string>();
  readonly #changes = new EventEmitter();
  /** Called when a commit's checks are dropped, so the reader forgets their ETags. */
  onCommitDropped: (repository: string, sha: string) => void = () => undefined;

  constructor() {
    this.#changes.setMaxListeners(0);
  }

  /** Keys: `pr:github.com/<repo>#<n>`, `github:<repo>` (the key waits use), and `*` for every PR. */
  onChange(key: string, listener: (record: PrRecord) => void): () => void {
    this.#changes.on(key, listener);
    return () => { this.#changes.off(key, listener); };
  }

  getPr(key: PullRequestKey): PrRecord | null {
    return key.host.toLowerCase() === 'github.com' ? this.getPrByNumber(key.repository, key.number) : null;
  }

  getPrByNumber(repository: string, number: number): PrRecord | null {
    return this.#prs.get(repository.toLowerCase())?.get(number) ?? null;
  }

  /** The open PR of a branch of the repository itself, else its newest. */
  getPrByHead(repository: string, branch: string): PrRecord | null {
    let found: PrRecord | null = null;
    for (const record of this.#prs.get(repository.toLowerCase())?.values() ?? []) {
      if (record.fromFork || record.headBranch?.toLowerCase() !== branch.toLowerCase()) continue;
      if (record.state === 'open') return record;
      if (!found || record.key.number > found.key.number) found = record;
    }
    return found;
  }

  /** Newest first. */
  listFinishedPrs(repository: string): PrRecord[] {
    return [...this.#prs.get(repository.toLowerCase())?.values() ?? []].filter((record) => record.state !== 'open')
      .sort((a, b) => parseMs(b.closedAt ?? b.updatedAt ?? '') - parseMs(a.closedAt ?? a.updatedAt ?? ''));
  }

  listOpenPrs(repository: string): PrRecord[] {
    return [...this.#prs.get(repository.toLowerCase())?.values() ?? []].filter((record) => record.state === 'open');
  }

  /** Whether one complete pass over the repository's open PRs has been applied. */
  isSeeded(repository: string): boolean {
    return this.#seeded.has(repository.toLowerCase());
  }

  markSeeded(repository: string): void {
    this.#seeded.add(repository.toLowerCase());
  }

  /** Returns the record, or null when the facts are older than what it holds or name an unknown PR without its state. */
  applyPr(repository: string, facts: PrFacts, now: number = Date.now()): PrRecord | null {
    const repo = repository.toLowerCase();
    let repoPrs = this.#prs.get(repo);
    if (!repoPrs) this.#prs.set(repo, repoPrs = new Map());
    let record = repoPrs.get(facts.number);
    if (!record) {
      if (facts.state === undefined) return null;
      record = {
        key: { host: 'github.com', repository: repo, number: facts.number },
        state: facts.state, isDraft: false, title: '', headBranch: null, fromFork: true, headSha: null, baseBranch: null, mergeable: null,
        reviewDecision: undefined, reviewRequested: false, checks: 'pending', author: null, updatedAt: null, mergedAt: null,
        closedAt: null, mergeCommitSha: null, version: 0, observedAt: now, changedAt: now,
      };
      repoPrs.set(facts.number, record);
    } else if (facts.updatedAt && record.updatedAt) {
      const age = parseMs(facts.updatedAt) - parseMs(record.updatedAt);
      // In the same second an open state cannot follow a finished one: GitHub reopens in a later event.
      if (age < 0 || (age === 0 && facts.state === 'open' && record.state !== 'open')) return null;
    }

    const before = this.#fingerprint(record);
    const moved = (facts.headSha !== undefined && facts.headSha !== record.headSha)
      || (facts.baseBranch !== undefined && facts.baseBranch !== record.baseBranch);
    if (moved) record.mergeable = null;
    const { number: _number, ...fields } = facts;
    Object.assign(record, fields, { observedAt: now, updatedAt: facts.updatedAt ?? record.updatedAt });
    this.#settle(record, before, now);
    if (record.version === 1) this.sweep(now);
    return record;
  }

  applyCheckRun(repository: string, sha: string, run: CheckRunRecord, now: number = Date.now()): void {
    const checks = this.#commit(repository, sha);
    checks.eventAt = now;
    const key = `${run.suiteId ?? ''}:${run.name}`;
    const existing = checks.runs.get(key);
    if (existing && (existing.id > run.id || (existing.id === run.id && existing.status === 'completed' && run.status !== 'completed'))) return;
    this.#withHead(repository, sha, now, () => { checks.runs.set(key, { ...run, recordedAt: now }); });
  }

  applyStatus(repository: string, sha: string, status: StatusRecord, now: number = Date.now()): void {
    const checks = this.#commit(repository, sha);
    checks.eventAt = now;
    if ((checks.statuses.get(status.context)?.at ?? 0) > status.at) return;
    this.#withHead(repository, sha, now, () => { checks.statuses.set(status.context, { ...status, recordedAt: now }); });
  }

  /**
   * A REST read of a commit's checks, started at `startedAt`. It replaces what
   * the store held, except what webhooks said after the read started. An
   * undefined list was not modified since its last read.
   */
  applyChecksRead(
    repository: string,
    sha: string,
    read: { runs?: readonly CheckRunRecord[]; statuses?: readonly StatusRecord[] },
    startedAt: number,
    now: number = Date.now(),
  ): void {
    const checks = this.#commit(repository, sha);
    this.#withHead(repository, sha, now, () => {
      if (read.runs) {
        const later = [...checks.runs].filter(([, run]) => run.recordedAt > startedAt);
        checks.runs = new Map([...read.runs.map((run) => [`${run.suiteId ?? ''}:${run.name}`, { ...run, recordedAt: startedAt }] as const), ...later]);
      }
      if (read.statuses) {
        const later = [...checks.statuses].filter(([, status]) => status.recordedAt > startedAt);
        checks.statuses = new Map([...read.statuses.map((status) => [status.context, { ...status, recordedAt: startedAt }] as const), ...later]);
      }
      checks.complete = true;
      checks.readAt = now;
    });
  }

  /** The commit was pushed while webhooks were delivering, so its checks are complete from the start. */
  markChecksComplete(repository: string, sha: string): void {
    this.#commit(repository, sha).complete = true;
  }

  /** How current a commit's checks are; null when nothing is known about it. */
  checksFreshness(repository: string, sha: string): Pick<CommitChecks, 'complete' | 'readAt' | 'eventAt'> | null {
    return this.#commits.get(`${repository.toLowerCase()}@${sha}`) ?? null;
  }

  /** The head's check rows, advisory checks left out, in the shape the checks rule judges. */
  checkRows(record: PrRecord): Array<CheckRow & { completedAt?: string | null }> {
    return this.#rows(record, false);
  }

  /** The head's advisory check rows. The merge gate counts them, as `gh pr view` lists them (PAN-7420). */
  advisoryRows(record: PrRecord): Array<CheckRow & { completedAt?: string | null }> {
    return this.#rows(record, true);
  }

  #rows(record: PrRecord, advisory: boolean): Array<CheckRow & { completedAt?: string | null }> {
    const checks = record.headSha ? this.#commits.get(`${record.key.repository}@${record.headSha}`) : undefined;
    if (!checks) return [];
    return [
      ...[...checks.runs.values()].filter((run) => isAdvisoryCheckName(run.name) === advisory)
        .map(({ suiteId, name, status, conclusion, startedAt, completedAt }) => ({ suiteId, name, status, conclusion, startedAt, completedAt })),
      ...[...checks.statuses.values()].filter((status) => isAdvisoryCheckName(status.context) === advisory)
        .map(({ context, state, targetUrl }) => ({ context, state, ...(targetUrl ? { targetUrl } : {}) })),
    ];
  }

  /** A commit's checks as they were recorded, advisory ones included. */
  checkRecords(repository: string, sha: string): { runs: CheckRunRecord[]; statuses: StatusRecord[] } {
    const checks = this.#commits.get(`${repository.toLowerCase()}@${sha}`);
    return {
      runs: [...checks?.runs.values() ?? []].map(({ recordedAt: _, ...run }) => run),
      statuses: [...checks?.statuses.values() ?? []].map(({ recordedAt: _, ...status }) => status),
    };
  }

  toSnapshot(record: PrRecord): PullRequestSnapshot {
    return {
      state: record.state, isDraft: record.isDraft, title: record.title, headBranch: record.headBranch, baseBranch: record.baseBranch,
      reviewState: toReviewState(record.reviewDecision, record.reviewRequested), checks: record.checks, mergeable: record.mergeable,
      additions: null, deletions: null, changedFiles: null, author: record.author,
      updatedAt: record.updatedAt, mergedAt: record.mergedAt, closedAt: record.closedAt, syncedAt: new Date(record.observedAt).toISOString(),
    };
  }

  /**
   * A merge moved this base, so the other open PRs on it may conflict now, and
   * GitHub sends no event for that. Returns the PRs whose `mergeable` was cleared.
   */
  clearMergeableOn(repository: string, baseBranch: string | null, now: number = Date.now()): number[] {
    const prs = this.listOpenPrs(repository).filter((record) => record.baseBranch === baseBranch);
    for (const record of prs) this.applyPr(repository, { number: record.key.number, mergeable: null }, now);
    return prs.map((record) => record.key.number);
  }

  dropPr(repository: string, number: number): void {
    this.#prs.get(repository.toLowerCase())?.delete(number);
  }

  /** Drop finished PRs past their time, then the oldest finished ones past the cap, then checks no open PR needs. */
  sweep(now: number = Date.now()): void {
    const all = [...this.#prs.values()].flatMap((prs) => [...prs.values()]);
    const finished = all.filter((record) => record.state !== 'open').sort((a, b) => a.changedAt - b.changedAt);
    let excess = all.length - MAX_PR_RECORDS;
    for (const record of finished) {
      if (excess <= 0 && now - record.changedAt < FINISHED_PR_TTL_MS) break;
      this.dropPr(record.key.repository, record.key.number);
      excess -= 1;
    }
    const heads = new Set(all.filter((record) => record.state === 'open').map((record) => `${record.key.repository}@${record.headSha}`));
    const loose = [...this.#commits].filter(([key]) => !heads.has(key))
      .sort(([, a], [, b]) => Math.max(a.eventAt ?? 0, a.readAt ?? 0) - Math.max(b.eventAt ?? 0, b.readAt ?? 0));
    for (const [key] of loose.slice(0, Math.max(0, loose.length - MAX_LOOSE_COMMITS))) {
      this.#commits.delete(key);
      const at = key.lastIndexOf('@');
      this.onCommitDropped(key.slice(0, at), key.slice(at + 1));
    }
  }

  #commit(repository: string, sha: string): CommitChecks {
    const key = `${repository.toLowerCase()}@${sha}`;
    let checks = this.#commits.get(key);
    if (!checks) this.#commits.set(key, checks = { runs: new Map(), statuses: new Map(), complete: false, readAt: null, eventAt: null });
    return checks;
  }

  /** Change a commit's checks, then publish each open PR whose result changed with them. */
  #withHead(repository: string, sha: string, now: number, change: () => void): void {
    const prs = this.listOpenPrs(repository).filter((record) => record.headSha === sha).map((record) => ({ record, before: this.#fingerprint(record) }));
    change();
    for (const { record, before } of prs) {
      record.observedAt = now;
      this.#settle(record, before, now);
    }
  }

  #fingerprint(record: PrRecord): string {
    return JSON.stringify([{ ...this.toSnapshot(record), syncedAt: '' }, record.headSha]);
  }

  #settle(record: PrRecord, before: string, now: number): void {
    // A finished PR keeps its last result: its commit's checks may be dropped.
    if (record.state === 'open') record.checks = checksState(this.checkRows(record));
    if (record.version > 0 && this.#fingerprint(record) === before) return;
    record.version += 1;
    record.changedAt = now;
    for (const key of [prStateKey(record.key.repository, record.key.number), `github:${record.key.repository}`, '*']) this.#changes.emit(key, record);
  }
}
