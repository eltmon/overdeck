/**
 * PAN-7419: a repository's issues that carry a pipeline phase label, open or closed.
 *
 * GitHub can only list them label by label: five requests per repository. This
 * keeps the last list, also over a restart, and asks for the issues that
 * changed since. GitHub moves `updated_at` when a label is put on or taken off,
 * so every issue that entered or left the list is among them. The list is read
 * in full when there is none, once a day (a renamed label changes no issue), and
 * when more changed than one page holds. The rules are those of `open-issue-list.ts`.
 */
import { STALE_PIPELINE_LABELS } from './cloister/label-reconciler.js';
import type { ChangedIssue } from './open-issue-list.js';

const FULL_READ_MS = 24 * 60 * 60_000;
/** The clock of this machine may be ahead of GitHub's; an issue that is listed twice does no harm. */
export const CHANGES_OVERLAP_MS = 5 * 60_000;

export interface PhaseLabeledList {
  /** When the read of these began; the next one asks for changes since then. */
  asOf: number;
  fullAt: number;
  issues: ChangedIssue[];
}

export interface PhaseLabeledListDeps {
  listAll: (owner: string, repo: string) => Promise<ChangedIssue[]>;
  listChanged: (owner: string, repo: string, since: string) => Promise<{ issues: ChangedIssue[]; complete: boolean }>;
  load: (repository: string) => PhaseLabeledList | null;
  save: (repository: string, list: PhaseLabeledList) => void;
}

const inList = (issue: ChangedIssue): boolean => STALE_PIPELINE_LABELS.some((label) => issue.labels.includes(label));

export async function listPhaseLabeledKept(owner: string, repo: string, deps: PhaseLabeledListDeps, now: () => number = Date.now): Promise<ChangedIssue[]> {
  const repository = `${owner}/${repo}`.toLowerCase();
  const kept = deps.load(repository);
  const startedAt = now();
  if (kept && startedAt - kept.fullAt < FULL_READ_MS && startedAt >= kept.asOf) {
    const changed = await deps.listChanged(owner, repo, new Date(kept.asOf - CHANGES_OVERLAP_MS).toISOString());
    if (changed.complete) {
      const issues = new Map(kept.issues.map((issue) => [issue.number, issue]));
      for (const issue of changed.issues) {
        if (inList(issue)) issues.set(issue.number, issue); else issues.delete(issue.number);
      }
      const list = { asOf: startedAt, fullAt: kept.fullAt, issues: [...issues.values()] };
      deps.save(repository, list);
      return list.issues;
    }
  }
  const issues = await deps.listAll(owner, repo);
  deps.save(repository, { asOf: startedAt, fullAt: startedAt, issues });
  return issues;
}

type ListChanged = PhaseLabeledListDeps['listChanged'];

/**
 * The open list and this one ask the same question in the same gather; one
 * request answers both. Only while it is on its way, and only for the same
 * `mark` of the repository's issues: an answer from before a change must not
 * be kept as the state after it. Without a mark nothing is shared.
 */
export function shareChanges(read: ListChanged, mark: (owner: string, repo: string) => string | undefined): ListChanged {
  const underWay = new Map<string, { since: number; mark: string; answer: ReturnType<ListChanged> }>();
  return (owner, repo, since) => {
    const key = `${owner}/${repo}`.toLowerCase();
    const now = mark(owner, repo);
    if (now === undefined) return read(owner, repo, since);
    const other = underWay.get(key);
    // An answer from an earlier moment on contains this one.
    if (other && other.mark === now && other.since <= Date.parse(since)) return other.answer;
    const entry = { since: Date.parse(since), mark: now, answer: read(owner, repo, since) };
    underWay.set(key, entry);
    const done = (): void => { if (underWay.get(key) === entry) underWay.delete(key); };
    entry.answer.then(done, done);
    return entry.answer;
  };
}
