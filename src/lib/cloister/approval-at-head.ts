/**
 * The merge gate's approval rule and its per-head answers (#3983, #4066 review).
 *
 * `approvalProvenAtHead` is the approval half of `evaluateMergeReadiness`, the
 * one rule the merge gate and the board's derived `ready` share. The answers
 * the gate reaches are kept here per issue, keyed by the head they were judged
 * at, so the board agrees with the gate without a forge read of its own: every
 * gate evaluation records one (the auto-merge scheduler's each tick, the merge
 * doors', the merge-ready walk, and — PAN-4597 — the approval refresher, which
 * keeps every approved, green, mergeable PR's answer fresh and records a
 * polyrepo GitLab member MR's answer itself, #6818), and a PR-facts
 * read whose trusted marker names the head records a proof. A miss, an expired answer or an answer for
 * another head is unknown, which never derives `ready`.
 *
 * PAN-5794: a polyrepo issue can have more than one open member PR (GitHub or
 * GitLab), each judged on its own head. Answers are kept per issue *and* per
 * PR (`facts.url ?? ''`, so a single-PR issue still has exactly one slot), so
 * recording one PR's answer never evicts another PR's. `cachedApprovalAtHead`
 * reads across every PR of the issue and answers for whichever one matches
 * the asked-for head (the newest when more than one does); `needsRefresh`
 * likewise asks whether *any* of the issue's PRs already has a fresh answer
 * at that head. #6832: member repos forked from one another can have PRs at the
 * same commit, so a caller that judges member PRs one by one passes the PR's
 * URL, and only that PR's answer counts.
 *
 * Process-local and short-lived, like the PR-facts cache: nothing here is
 * stored anywhere or answers anything a fresh gate evaluation would not. It has
 * no runtime imports, so the derived-state loader can read it without pulling
 * the forge readers into its module graph.
 */
/** The `PrFacts` fields the approval rule reads (declared here so this module imports nothing). */
export interface ApprovalFacts {
  forge: 'github' | 'gitlab' | null;
  approved: boolean;
  approvedAtHead?: boolean;
  changesRequested: boolean;
}

interface RecordedFacts extends ApprovalFacts {
  issueId: string;
  headSha: string | null;
  open: boolean;
  draft: boolean;
  exists: boolean;
  error?: string;
  /** The PR's own URL, so a polyrepo issue's member PRs each keep their own answer. */
  url?: string | null;
}

/**
 * Whether the approval for a merge is proven. On GitHub it must stand on the
 * exact head (`approvedAtHead`: a trusted marker naming it, or a trusted
 * reviewer's standing review of it); a GitLab MR needs a named approver
 * (`approved`). Owed rework never counts.
 */
export function approvalProvenAtHead(facts: ApprovalFacts): boolean {
  if (facts.changesRequested) return false;
  return facts.forge === 'github' ? facts.approvedAtHead === true : facts.approved === true;
}

/** A gate's answer outlives a few scheduler ticks, never much more. */
export const GATE_ANSWER_TTL_MS = 5 * 60_000;
/**
 * PAN-4597: the approval refresher re-asks the gate once an answer is this
 * old, so an approved, green, mergeable PR keeps an unexpired answer and stays
 * `ready` between merges instead of decaying after `GATE_ANSWER_TTL_MS`.
 */
export const GATE_ANSWER_REFRESH_AFTER_MS = 3 * 60_000;
/** A read's marker proof lives as long as the PR-facts cache entry it came from. */
const READ_PROOF_TTL_MS = 60_000;

interface Answer { readonly head: string; readonly approved: boolean; readonly at: number }

/** Per issue, per PR (`facts.url ?? ''` lower-cased) — see the module header. */
const gateAnswers = new Map<string, Map<string, Answer>>();
const readProofs = new Map<string, Map<string, Answer>>();
const listeners = new Set<(issueId: string) => void>();

function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x));
}

function answerFor(facts: RecordedFacts): { issueId: string; prKey: string; answer: Answer } | null {
  if (facts.error || !facts.exists || !facts.headSha) return null;
  return {
    issueId: facts.issueId.toUpperCase(),
    prKey: (facts.url ?? '').toLowerCase(),
    answer: {
      head: facts.headSha.toLowerCase(),
      approved: facts.open && !facts.draft && approvalProvenAtHead(facts),
      at: Date.now(),
    },
  };
}

/** Drop an issue's entries that are no longer unexpired, so the map never grows unbounded. */
function pruneExpired(byPr: Map<string, Answer>, now: number, ttlMs: number): void {
  for (const [prKey, answer] of byPr) {
    if (now - answer.at >= ttlMs) byPr.delete(prKey);
  }
}

/** The newest unexpired answer of the issue's PRs (only `url`'s, when given) whose head matches, if any. */
function newestMatching(
  byIssue: Map<string, Map<string, Answer>>,
  issueId: string,
  headSha: string,
  now: number,
  ttlMs: number,
  url?: string,
): Answer | undefined {
  const byPr = byIssue.get(issueId);
  if (!byPr) return undefined;
  let best: Answer | undefined;
  for (const [prKey, answer] of byPr) {
    if (url && prKey !== url.toLowerCase()) continue;
    if (now - answer.at >= ttlMs) continue;
    if (!sameCommit(answer.head, headSha)) continue;
    if (!best || answer.at > best.at) best = answer;
  }
  return best;
}

function notify(issueId: string): void {
  for (const listener of listeners) {
    try {
      listener(issueId);
    } catch {
      // A listener's failure never fails the gate or read that recorded the answer.
    }
  }
}

/** Whether `previous` still stands (unexpired) for the same head with the same answer. */
function unchanged(previous: Answer | undefined, next: Answer, ttlMs: number): boolean {
  return previous !== undefined
    && next.at - previous.at < ttlMs
    && previous.head === next.head
    && previous.approved === next.approved;
}

/** Record the merge gate's answer for the facts' issue and PR at their head. */
export function recordApprovalAtHead(facts: RecordedFacts): void {
  const recorded = answerFor(facts);
  if (!recorded) return;
  let byPr = gateAnswers.get(recorded.issueId);
  if (!byPr) {
    byPr = new Map();
    gateAnswers.set(recorded.issueId, byPr);
  }
  const previous = byPr.get(recorded.prKey);
  byPr.set(recorded.prKey, recorded.answer);
  pruneExpired(byPr, recorded.answer.at, GATE_ANSWER_TTL_MS);
  // An expired answer already reads as unknown, so replacing it is a change.
  if (unchanged(previous, recorded.answer, GATE_ANSWER_TTL_MS)) return;
  notify(recorded.issueId);
}

/** Record a PR-facts read that proves the approval at its head (a marker naming it). */
export function recordReadApprovalAtHead(facts: RecordedFacts): void {
  const recorded = answerFor(facts);
  if (!recorded?.answer.approved) return;
  let byPr = readProofs.get(recorded.issueId);
  if (!byPr) {
    byPr = new Map();
    readProofs.set(recorded.issueId, byPr);
  }
  const previous = byPr.get(recorded.prKey);
  byPr.set(recorded.prKey, recorded.answer);
  pruneExpired(byPr, recorded.answer.at, READ_PROOF_TTL_MS);
  if (unchanged(previous, recorded.answer, READ_PROOF_TTL_MS)) return;
  notify(recorded.issueId);
}

/**
 * The approval answer for this issue at this head: the gate's answer when one
 * of the issue's PRs judged exactly this head recently (the newest, when more
 * than one PR shares the head), else `true` when a recent read proved it,
 * else `undefined` (unknown). With `url`, only that PR's answers count.
 */
export function cachedApprovalAtHead(issueId: string, headSha: string | null | undefined, url?: string): boolean | undefined {
  if (!headSha) return undefined;
  const key = issueId.toUpperCase();
  const now = Date.now();
  const judged = newestMatching(gateAnswers, key, headSha, now, GATE_ANSWER_TTL_MS, url);
  if (judged) return judged.approved;
  const read = newestMatching(readProofs, key, headSha, now, READ_PROOF_TTL_MS, url);
  if (read) return true;
  return undefined;
}

/**
 * PAN-4597: whether the gate should judge this issue at this head again — none
 * of the issue's PRs (only `url`'s, when given) has an answer for exactly this head younger than
 * `GATE_ANSWER_REFRESH_AFTER_MS`. A read proof does not count: it lives only
 * as long as one PR-facts cache entry.
 */
export function approvalAtHeadNeedsRefresh(issueId: string, headSha: string | null | undefined, url?: string): boolean {
  if (!headSha) return false;
  return newestMatching(gateAnswers, issueId.toUpperCase(), headSha, Date.now(), GATE_ANSWER_REFRESH_AFTER_MS, url) === undefined;
}

/**
 * Called with the issue whenever its answer changes: a gate answer or a read's
 * proof that is new, replaces an expired one, or differs in head or value.
 * Returns an unsubscribe.
 */
export function onApprovalAtHeadChanged(listener: (issueId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forget every answer. Exported for tests. */
export function resetApprovalAtHeadCache(): void {
  gateAnswers.clear();
  readProofs.clear();
}
