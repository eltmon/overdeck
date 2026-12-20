/**
 * Each open GitLab MR's own facts (`glab mr view` plus the approvals
 * endpoint), shared by every reader in the process (PAN-4753 WI-4, #5792).
 *
 * GitLab's MR list endpoint omits `head_pipeline` and the named approvers, so
 * the ready set (`ready-set.ts`), the derived state (`readMrWithGlab`), the
 * merge-train board and the approval refresher need facts one MR at a time.
 *
 * PAN-6908: facts are kept per MR and read again only when something can have
 * changed. The newest listing row in the process is compared with the row the
 * facts were read for (`gitlab-mr-facts-schedule.ts` has the rule). Reads are
 * background work on GitLab's per-user limit, so they go through one queue:
 * at most 20 requests in any 60 seconds, of which 4 for work that can wait.
 *
 * - A caller waits only for a read that has started. An MR whose read has no
 *   budget yet answers with `error` ("is not read yet"), which is unknown and
 *   never "not approved".
 * - Facts of another head, or 30 minutes old, are never served.
 * - A failed read is tried again after 15 seconds. When a changed row asked
 *   for it, the error is the answer until then; otherwise the kept facts are.
 * - Nothing that merges may read here: the merge gate reads the MR itself.
 *
 * This module has no runtime import of the forge readers: it loads
 * `pr-facts.js` and `gitlab-mr-readers.js` on first use, so the derived-state
 * module graph does not pull them in.
 */
import { gitLabMergeable } from '../cloister/gitlab-merge-status.js';
import type { PrFacts } from '../cloister/pr-facts.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { withoutGitLabWait } from '../gitlab-quota/gate.js';
import { costOf, type MrReadNeed, readNeed } from './gitlab-mr-facts-schedule.js';
import { type GlabMrRow, lastOpenMergeRequest } from './gitlab-mr-rows.js';

/** The listing-row fields a facts read needs. */
export type MrFactsRow = GlabMrRow;

/** Facts requests in any 60 seconds. */
export const FACTS_REQUESTS_PER_MINUTE = 20;
/** Part of the budget above: safety reads, red pipelines, first reads of MRs that cannot merge. */
export const SLOW_REQUESTS_PER_MINUTE = 4;
const WINDOW_MS = 60_000;
const FAILED_READ_RETRY_MS = 15_000;
/** A queued MR that nobody asked for in this time is dropped. */
const ASKED_WITHIN_MS = 5 * 60_000;
const FORGET_AFTER_MS = 60 * 60_000;

/** A read of one part of the MR; the other part stays as it was. */
export interface PartialMrRead {
  readonly parts: 'view' | 'approvals';
  readonly previous: PrFacts;
}

/** Reads one MR's facts from its listing row; only one part of them when `partial` is given. */
export type GitLabMrFactsReader = (issueId: string, row: MrFactsRow, partial?: PartialMrRead) => Promise<PrFacts>;

/** A full read costs two requests (the detail and the approvals), a partial one costs one. */
export const defaultGitLabMrFactsReader: GitLabMrFactsReader = async (issueId, row, partial) => {
  const { readGitLabMrFacts } = await import('../cloister/pr-facts.js');
  const mr = { ...row, source_branch: row.source_branch ?? '' };
  if (!partial) return readGitLabMrFacts(issueId, mr);

  const { parts, previous } = partial;
  if (parts === 'view') {
    return readGitLabMrFacts(issueId, mr, { readGitLabApprovals: async () => ({ approved_by: previous.approved ? [{}] : [] }) });
  }
  const { parseGitLabHost, parseGitLabProjectPath, readGitLabMrApprovals } = await import('../cloister/gitlab-mr-readers.js');
  const projectPath = parseGitLabProjectPath(row.web_url);
  if (!projectPath || !row.iid) return readGitLabMrFacts(issueId, mr);
  try {
    const approvals = await readGitLabMrApprovals(projectPath, row.iid, parseGitLabHost(row.web_url));
    const approved = (approvals.approved_by?.length ?? 0) > 0;
    return { ...previous, approved, reviewDecision: approved ? 'APPROVED' : 'REVIEW_REQUIRED' };
  } catch (cause) {
    return { ...previous, error: `GitLab MR approvals read failed for !${row.iid}: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
};

interface Entry {
  issueId: string;
  read: GitLabMrFactsReader;
  /** The newest row known, and when the listing read it (0 for a caller's own row). */
  row: GlabMrRow;
  rowReadAt: number;
  facts?: PrFacts;
  /** The row the facts were last read for. */
  readRow?: GlabMrRow;
  /** When the last good read of each part started. */
  viewAt: number;
  approvalsAt: number;
  askedAt: number;
  /** `changed`: the failed read was for a new or changed row, so the kept facts are no longer an answer. */
  failed?: { readonly facts: PrFacts; readonly at: number; readonly changed: boolean };
  reading?: Promise<void>;
}

/** Keyed `<repoPath>|<iid>`. */
const entries = new Map<string, Entry>();
const queued = new Set<string>();
/** The reads started in the last minute. */
let spent: Array<{ readonly at: number; readonly cost: number; readonly slow: boolean }> = [];
let timer: ReturnType<typeof setTimeout> | null = null;

const isSlow = (need: MrReadNeed): boolean => need.rank === 4;

/** The MR's identity with no verdict: what a caller gets when there are no facts to serve. */
function unreadFacts(issueId: string, row: GlabMrRow, error: string): PrFacts {
  return {
    issueId: issueId.toUpperCase(),
    forge: 'gitlab',
    url: row.web_url ?? null,
    number: row.iid ?? null,
    exists: true,
    open: true,
    merged: false,
    closed: false,
    draft: row.draft === true,
    headSha: row.sha ?? null,
    headBranch: row.source_branch ?? null,
    reviewDecision: null,
    approved: false,
    changesRequested: false,
    mergeable: null,
    mergeableState: null,
    checks: 'none',
    testChecks: 'none',
    error,
  };
}

function needOf(entry: Entry, now: number): MrReadNeed | null {
  if (entry.reading || (entry.failed && now - entry.failed.at < FAILED_READ_RETRY_MS)) return null;
  return readNeed(entry, now);
}

function fits(cost: number, slow: boolean, now: number): boolean {
  spent = spent.filter((read) => now - read.at < WINDOW_MS);
  const used = (reads: typeof spent): number => reads.reduce((sum, read) => sum + read.cost, 0);
  return used(spent) + cost <= FACTS_REQUESTS_PER_MINUTE
    && (!slow || used(spent.filter((read) => read.slow)) + cost <= SLOW_REQUESTS_PER_MINUTE);
}

/** Start every queued read the budget allows, most urgent first. */
function drain(): void {
  const now = Date.now();
  for (const [key, entry] of entries) if (now - entry.askedAt >= FORGET_AFTER_MS) entries.delete(key);

  const due: Array<{ readonly key: string; readonly entry: Entry; readonly need: MrReadNeed }> = [];
  for (const key of queued) {
    const entry = entries.get(key);
    const asked = entry !== undefined && now - entry.askedAt < ASKED_WITHIN_MS;
    const need = asked ? needOf(entry, now) : null;
    if (asked && need) due.push({ key, entry, need });
    // A failed read stays queued, so it is tried again once its pause ends.
    else if (!asked || !entry.failed) queued.delete(key);
  }
  due.sort((a, b) => a.need.rank - b.need.rank || a.need.dueAt - b.need.dueAt);

  for (const { key, entry, need } of due) {
    if (!fits(costOf(need.parts), isSlow(need), now)) {
      // A blocked slow read needs no timer: the next ask tries it again.
      if (!isSlow(need) && !timer && spent[0]) {
        timer = setTimeout(() => { timer = null; drain(); }, spent[0].at + WINDOW_MS - now);
        timer.unref?.();
      }
      return;
    }
    queued.delete(key);
    entry.reading = start(entry, need, now);
  }
}

/**
 * One read. The queue may run inside another caller's merge scope, so the read
 * always names itself a background call and never waits out a rate limit.
 */
async function start(entry: Entry, { parts, rank }: MrReadNeed, now: number): Promise<void> {
  spent.push({ at: now, cost: costOf(parts), slow: rank === 4 });
  const { issueId, row, read, facts: previous } = entry;
  let facts: PrFacts;
  try {
    facts = await withGitHubCaller('pr-cache', () => withoutGitLabWait(async () => (
      parts === 'all' || !previous ? read(issueId, row) : read(issueId, row, { parts, previous }))));
  } catch (cause) {
    facts = unreadFacts(issueId, row, `GitLab MR !${row.iid} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  entry.reading = undefined;
  if (facts.error) {
    entry.failed = { facts, at: Date.now(), changed: rank === 0 || rank === 1 || rank === 3 };
    return;
  }
  entry.failed = undefined;
  entry.facts = facts;
  entry.readRow = row;
  if (parts !== 'approvals') entry.viewAt = now;
  if (parts !== 'view') entry.approvalsAt = now;
}

/** The kept facts, when they are for the row's head and not too old. */
function usableFacts(entry: Entry): PrFacts | undefined {
  if (!entry.facts || entry.readRow?.sha !== entry.row.sha || readNeed(entry, Date.now())?.replaces) return undefined;
  return entry.facts;
}

/** The row's merge status is computed for each listing, so a newer row knows it better than the kept detail. */
function withRowMergeStatus(entry: Entry, facts: PrFacts): PrFacts {
  const status = entry.row.detailed_merge_status ?? entry.row.merge_status;
  if (entry.rowReadAt <= entry.viewAt || status === undefined) return facts;
  return { ...facts, mergeable: gitLabMergeable(entry.row), mergeableState: status };
}

/** The entry with the newest row: the last listing's, and the caller's own only when no listing has the MR. */
function askFor(repoPath: string, issueId: string, row: MrFactsRow, read: GitLabMrFactsReader): Entry {
  const key = `${repoPath}|${row.iid}`;
  const known = entries.get(key);
  const listed = row.iid === undefined ? undefined : lastOpenMergeRequest(repoPath, row.iid);
  // Some callers pass only the number, URL, head and branch.
  const own = known && known.row.sha === row.sha
    ? { ...known.row, ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) }
    : row;
  const entry: Entry = Object.assign(known ?? { viewAt: 0, approvalsAt: 0 }, {
    issueId, read, row: listed?.row ?? own, rowReadAt: listed?.readAt ?? 0, askedAt: Date.now(),
  });
  entries.set(key, entry);
  queued.add(key);
  drain();
  return entry;
}

/** The open MR's facts at its newest known head. Never rejects; `error` is set when they are unknown. */
export async function readCachedGitLabMrFacts(
  repoPath: string,
  issueId: string,
  row: MrFactsRow,
  read: GitLabMrFactsReader = defaultGitLabMrFactsReader,
): Promise<PrFacts> {
  const entry = askFor(repoPath, issueId, row, read);
  if (entry.reading && (!usableFacts(entry) || entry.readRow?.updated_at !== entry.row.updated_at)) await entry.reading;
  if (entry.failed?.changed) return entry.failed.facts;
  const facts = usableFacts(entry);
  if (facts) return withRowMergeStatus(entry, facts);
  return entry.failed?.facts
    ?? unreadFacts(issueId, entry.row, `GitLab MR !${entry.row.iid} is not read yet: background reads are spread over time`);
}

/** Test seam. */
export function _resetGitLabMrFactsCacheForTests(): void {
  entries.clear();
  queued.clear();
  spent = [];
  if (timer) clearTimeout(timer);
  timer = null;
}
