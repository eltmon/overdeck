/**
 * Delivers durable review-verdict feedback to the work agent. Agent messages
 * use a key derived from the issue and review run so one review cycle is
 * model-visible at most once; callers without a run ID fall back to the
 * reviewed anchor (plus the review pass episode), or deliver unkeyed if
 * neither identity exists. A delivered key is journaled (`feedback.delivered`)
 * and a repeat is skipped on every backend (#4035). ACP, Codex app-server
 * (PAN-6190) and Channels targets fall back to unkeyed delivery because
 * those transports cannot enforce the key.
 * Repeated keyed suppressions surface a needs-you escalation before duplicate
 * delivery attempts consume the work agent's context window.
 * Every verdict that does not reach the agent is journaled as
 * `feedback.undelivered` with its reason (PAN-6190), or as `feedback.waiting`
 * while there is too little memory to start the agent (PAN-8472).
 * A verdict is never held back (PAN-7298). When a blocker comes back that the
 * author was told about before, the message says so, the Flywheel gets one
 * line (undelivered-feedback-patrol.ts), and `automatic-review-hold.ts` stops the
 * rounds Overdeck would start by itself.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { messageAgent } from '../agents/messaging.js';
import { runGh } from '../github-quota/run-gh.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { PAN_DIRNAME } from '../pan-dir/types.js';
import { writeFeedbackFile } from './feedback-writer.js';
import { resolveIssueFeedbackTarget, surfaceIssueFeedbackNeedsYou } from './feedback-target.js';
import {
  feedbackAlreadyDelivered,
  passingVerdictCount,
  recordFeedbackDelivered,
  recordFeedbackSkipped,
  type recordFeedbackUndelivered,
  recordFeedbackWaiting,
  reviewFeedbackKey,
  reviewRunFeedbackKey,
  verdictEpisodeIdentity,
} from './feedback-delivery-record.js';
import { findVerdictReport } from './review-verdict-report.js';
import { getPrFacts, type PrFacts } from './pr-facts.js';
import { publicReviewText } from './public-review-text.js';
import { judgeReviewRound, type RepeatedBlocker } from './review-rounds.js';
import { reportUndeliveredFeedback } from './undelivered-feedback.js';

// PAN-1837: bounded same-key retries for ambiguous keyed deliveries. The
// common ambiguity source is a delivery racing an agent resume, which
// resolves within seconds once the supervisor finishes binding its socket.
const AMBIGUOUS_DELIVERY_RETRIES = 3;
const AMBIGUOUS_DELIVERY_RETRY_MS = 2_000;

type ReviewVerdict = 'blocked' | 'failed';

export interface DeliverReviewVerdictFeedbackOptions {
  issueId: string;
  verdict: ReviewVerdict;
  notes?: string;
  workspacePath?: string;
  prUrl?: string;
  slotItemId?: string;
  runId?: string;
}

export interface DeliverReviewVerdictFeedbackResult {
  feedbackPath?: string;
  synthesisPath?: string;
  prCommentPosted: boolean;
  agentMessageSent: boolean;
  /** PAN-6190: why the work agent was not told, also journaled as `feedback.undelivered`. */
  undeliveredReason?: string;
  /** PAN-8472: why the message waits, journaled with it as `feedback.waiting`. */
  waitingReason?: string;
}


/** The report of the run whose verdict is delivered; the newest one when the caller names no run, or it left none. */
async function findSynthesis(workspacePath: string, runId: string | undefined): Promise<{ path: string; body: string } | null> {
  const reviewRoot = join(workspacePath, PAN_DIRNAME, 'review');
  if (!existsSync(reviewRoot)) return null;
  const own = runId ? findVerdictReport(join(reviewRoot, runId)) : null;
  if (own) return { path: own.path, body: await readFile(own.path, 'utf-8') };

  let latest: { path: string; mtimeMs: number } | null = null;
  const entries = await readdir(reviewRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const report = findVerdictReport(join(reviewRoot, entry.name));
    if (!report) continue;
    const fileStat = await stat(report.path);
    if (!latest || fileStat.mtimeMs > latest.mtimeMs) {
      latest = { path: report.path, mtimeMs: fileStat.mtimeMs };
    }
  }

  if (!latest) return null;
  return { path: latest.path, body: await readFile(latest.path, 'utf-8') };
}

function parseGitHubPrUrl(prUrl: string | undefined): { owner: string; repo: string; number: string } | null {
  const match = prUrl?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, number: match[3]! };
}

/** What the author reads when a blocker came back that they were told about, or nothing. */
function repeatedBlockerNote(issueId: string, repeated: readonly RepeatedBlocker[], prUrl: string | undefined): string | undefined {
  if (repeated.length === 0) return undefined;
  const which = repeated.map(({ heading }) => `"${heading}"`).join(', ');
  // Replies are read from GitHub only (`author-replies.ts`).
  // PAN-8090: the agent of a private ticket writes nothing on the pull request.
  const disagree = issueStaysLocal(issueId) || splitProjectOf(issueId)
    ? 'ask the operator with `pan ask`.'
    : prUrl?.includes('/-/merge_requests/')
    ? 'ask the operator with `pan ask`: the next reviewer does not see comments on a merge request.'
    : 'say why in a comment on the pull request, which the next reviewer reads.';
  return `The same blocker came back after you were told about it: ${which}. If you disagree with the reviewer, ${disagree} Overdeck starts no further round by itself: run \`pan review request ${issueId}\` when you are ready.`;
}

const reviewHeading = (issueId: string, verdict: ReviewVerdict): string => `# Review ${verdict === 'blocked' ? 'CHANGES REQUESTED' : 'FAILED'} for ${issueId}`;

function buildReviewFeedbackBody(opts: {
  issueId: string;
  verdict: ReviewVerdict;
  notes?: string;
  synthesisBody?: string;
  synthesisPath?: string;
  repeatedNote?: string;
}): string {
  const synthesis = opts.synthesisBody?.trim() || opts.notes?.trim() || 'Review did not provide a synthesis summary.';
  const sourceLine = opts.synthesisPath ? `\n\nSource: ${opts.synthesisPath}` : '';

  return `${reviewHeading(opts.issueId, opts.verdict)}\n\n${synthesis}${sourceLine}${opts.repeatedNote ? `\n\n## The same blocker came back\n\n${opts.repeatedNote}` : ''}\n\n## Required action\n\nFix every blocking review finding, commit the fixes, then re-request review with:\n\n${issueStaysLocal(opts.issueId)
    ? `\`pan done ${opts.issueId} -c "Fixed review issues"\`\n\nThis project stays on this computer, so push nothing.`
    : `\`pan review request ${opts.issueId} -m "Fixed review issues"\``}`;
}

// PAN-2518: the PR-comment POST is advisory — the review verdict is already
// durable (setReviewStatusSync + writeFeedbackFile) before we get here. A `gh
// api` call that STALLS (not rejects) on a network hiccup must never block the
// caller: `pan admin specialists done` is shelled out from the review agent's
// own session, so a hung POST leaves that agent waiting on a never-returning
// command and the issue stalls in-review. A bounded timeout turns a stall into
// a rejection the caller already swallows.
const PR_COMMENT_TIMEOUT_MS = 15_000;
const suppressedReviewFeedbackDeliveries = new Map<string, number>();
const REPEATED_DELIVERY_LOOP_MESSAGE =
  'Review feedback for this verdict was already delivered to the agent; the pipeline re-triggered delivery 3+ times — possible stuck loop. Open the agent and tell it what to do.';

/**
 * Count a suppressed re-delivery of one verdict key and surface needs-you on
 * the second: the pipeline is re-triggering delivery in a loop. Fed by both
 * the journal check (#4035) and a keyed store's `deduplicated` outcome. The
 * count lives in the pipeline journal (`feedback.skipped`), so it holds across
 * `pan admin specialists done` processes; with no workspace to journal to it
 * falls back to this process's memory.
 */
async function noteSuppressedReviewDelivery(
  issueId: string,
  dedupKey: string,
  feedbackPath: string,
  workspacePath: string | undefined,
): Promise<void> {
  let suppressedCount = recordFeedbackSkipped(workspacePath, {
    issueId, kind: 'review', dedupKey, source: 'review-verdict-feedback',
  });
  if (suppressedCount === undefined) {
    suppressedCount = (suppressedReviewFeedbackDeliveries.get(dedupKey) ?? 0) + 1;
    suppressedReviewFeedbackDeliveries.set(dedupKey, suppressedCount);
  }
  if (suppressedCount !== 2) return;
  try {
    await surfaceIssueFeedbackNeedsYou(issueId, REPEATED_DELIVERY_LOOP_MESSAGE, {
      specialist: 'review-agent',
      feedbackPath,
    });
  } catch (err) {
    console.warn(`[review-verdict-feedback] Could not surface repeated delivery loop for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function postPrComment(prUrl: string | undefined, body: string): Promise<boolean> {
  const parsed = parseGitHubPrUrl(prUrl);
  if (!parsed) return false;

  await runGh(
    ['api', `repos/${parsed.owner}/${parsed.repo}/issues/${parsed.number}/comments`, '--field', `body=${body}`],
    { caller: 'review', timeout: PR_COMMENT_TIMEOUT_MS, killSignal: 'SIGKILL' },
  );
  return true;
}

/**
 * Deliver a review verdict to the work agent: PR comment, feedback file, and
 * agent message. Recoverable failures (PR comment, messaging, synthesis
 * lookup) are swallowed and reported through the result flags; only the
 * feedback-file write reports its error in the result.
 */
export async function deliverReviewVerdictFeedback(
  opts: DeliverReviewVerdictFeedbackOptions,
): Promise<DeliverReviewVerdictFeedbackResult> {
  const issueId = opts.issueId.toUpperCase();
  const resolved = resolveProjectFromIssueSync(issueId);
  const workspacePath = opts.workspacePath
    ?? (resolved ? join(resolved.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`) : undefined);
  // PAN-3917: the PR is the source for the URL and the reviewed anchor; the
  // round artifacts are the source for convergence. Nothing is read off a row.
  // PAN-8021: a project that stays on this computer has no pull request to ask about.
  const staysLocal = issueStaysLocal(issueId);
  const facts: Partial<PrFacts> = staysLocal ? {} : await getPrFacts(issueId);

  // #4035: without a run id the identity is the head plus the review pass
  // episode, so a head that fails, passes, then fails again is told twice.
  const dedupKey = opts.runId
    ? reviewRunFeedbackKey(workspacePath, issueId, opts.runId)
    : facts.headSha
      ? reviewFeedbackKey(issueId, verdictEpisodeIdentity(`anchor:${facts.headSha}`, passingVerdictCount(workspacePath, 'review')))
      : undefined;
  // PAN-3151, PAN-7298: did a blocker come back that the author was told about?
  const { blockers, repeated } = judgeReviewRound(workspacePath, opts.runId, dedupKey);
  const repeatedNote = repeatedBlockerNote(issueId, repeated, opts.prUrl ?? facts.url ?? undefined);
  // What the next round is compared with, and what stops automatic rounds and tells the Flywheel.
  const blockerData = {
    ...(blockers.length > 0 ? { blockers } : {}),
    ...(repeated.length > 0 ? { repeatedBlockers: repeated.map(({ heading }) => heading) } : {}),
  };
  const synthesis = workspacePath && existsSync(workspacePath)
    ? await findSynthesis(workspacePath, opts.runId)
    : null;
  const markdownBody = buildReviewFeedbackBody({
    issueId,
    verdict: opts.verdict,
    notes: opts.notes,
    synthesisBody: synthesis?.body,
    synthesisPath: synthesis?.path,
    repeatedNote,
  });

  let prCommentPosted = false;
  try {
    // PAN-8090: people read the pull request who may not read a private ticket. The file below has everything.
    const short = await publicReviewText(issueId, { heading: reviewHeading(issueId, opts.verdict), notes: opts.notes, blockers }, workspacePath);
    prCommentPosted = await postPrComment(opts.prUrl ?? facts.url ?? undefined, short ?? markdownBody);
  } catch (err) {
    console.warn(`[review-verdict-feedback] Failed to post PR comment for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const fileResult = await writeFeedbackFile({
    issueId,
    workspacePath,
    specialist: 'review-agent',
    outcome: opts.verdict === 'blocked' ? 'changes-requested' : 'failed',
    summary: `Review ${opts.verdict.toUpperCase()}: ${(opts.notes ?? synthesis?.body ?? '').slice(0, 80)}`,
    markdownBody,
  });

  let agentMessageSent = false;
  // PAN-6190: every way the work agent is left untold is journaled, so the
  // Flywheel board shows "review feedback not delivered" instead of a verdict
  // with no visible delivery outcome.
  let undeliveredReason: string | undefined;
  let waitingReason: string | undefined;
  const undelivered = (reason: string): Parameters<typeof recordFeedbackUndelivered>[1] => {
    undeliveredReason = reason;
    return {
      issueId, kind: 'review', ...(dedupKey ? { dedupKey } : {}), reason, source: 'review-verdict-feedback',
      details: { ...(fileResult.filePath ? { feedbackPath: fileResult.filePath } : {}), ...blockerData },
    };
  };
  // PAN-7274: the entry alone. deacon-lite tells the Flywheel, then the operator, and clears the row.
  const reportUndelivered = async (reason: string): Promise<void> => {
    try {
      await reportUndeliveredFeedback(workspacePath, undelivered(reason), { specialist: 'review-agent', slotItemId: opts.slotItemId });
    } catch (err) {
      console.warn(`[review-verdict-feedback] Could not report the undelivered feedback for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (fileResult.success && fileResult.filePath) {
    if (dedupKey && feedbackAlreadyDelivered(workspacePath, dedupKey)) {
      // #4035: the journal records that this verdict's feedback already
      // reached the agent. Checked before a target is resolved (or revived)
      // and before any backend prompt, so it holds on Herdr, whose prompt
      // path does not enforce the key across processes.
      console.log(`[review-verdict-feedback] Feedback for ${issueId} (${dedupKey}) was already delivered; not re-sending`);
      agentMessageSent = true;
      await noteSuppressedReviewDelivery(issueId, dedupKey, fileResult.filePath, workspacePath);
    } else {
      const message = `SPECIALIST FEEDBACK: review-agent reported ${opts.verdict.toUpperCase()} for ${issueId}.\n\nMUST READ: ${fileResult.filePath}\n\nUse your Read tool to open this file, read every line, then fix ALL review findings.${repeatedNote ? ` ${repeatedNote}` : ''} Do NOT stop at the prompt.`;
      try {
        // PAN-2209/PAN-2461: resolveIssueFeedbackTarget's built-in resurrection ladder
        // (unpause pipeline pauses, clear troubled gates, resume stopped agents) handles
        // every non-live target; no local reviver override.
        const target = await resolveIssueFeedbackTarget(issueId, {
          itemId: opts.slotItemId,
        });
        if ('agentId' in target) {
          try {
            // PAN-2668: a blocked/failed review verdict owes rework — re-drive a
            // stopped-by-user agent with a completed handoff instead of queueing.
            let deliveryOutcome;
            let ambiguousRetries = 0;
            for (;;) {
              try {
                deliveryOutcome = await messageAgent(target.agentId, message, 'review-verdict', {
                  owesRework: true,
                  feedbackRedelivery: true,
                  ...(dedupKey ? { dedupKey } : {}),
                });
                break;
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                // An ambiguous keyed outcome means the supervisor may or may not
                // have completed the injection; its contract (delivery.ts,
                // AmbiguousKeyedDeliveryError) is to retry the SAME key at the
                // SAME tier — the supervisor's dedup store absorbs a duplicate.
                // Without this retry a delivery that raced an agent resume
                // stranded rework behind feedback_delivery_needs_you (PAN-1837).
                if (
                  err instanceof Error
                  && err.name === 'AmbiguousKeyedDeliveryError'
                  && ambiguousRetries < AMBIGUOUS_DELIVERY_RETRIES
                ) {
                  ambiguousRetries += 1;
                  console.warn(
                    `[review-verdict-feedback] ambiguous keyed delivery to ${target.agentId} — retrying the same key (${ambiguousRetries}/${AMBIGUOUS_DELIVERY_RETRIES}): ${reason}`,
                  );
                  await new Promise((resolve) => setTimeout(resolve, AMBIGUOUS_DELIVERY_RETRY_MS));
                  continue;
                }
                if (!reason.includes('cannot enforce a dedup key')) throw err;
                // ACP, Codex app-server and explicit Channels targets cannot enforce keyed delivery.
                // Delivery still wins over deduplication for those transports.
                console.warn(
                  `[review-verdict-feedback] ${target.agentId} cannot enforce keyed delivery; retrying unkeyed`,
                );
                deliveryOutcome = await messageAgent(
                  target.agentId,
                  message,
                  'review-verdict',
                  { owesRework: true, feedbackRedelivery: true },
                );
                break;
              }
            }
            // PAN-3846: delivered now means "confirmed as a new turn" for
            // Claude Code targets. A non-throwing delivered:false (injected
            // but no turn appeared) is the same stall as an unreachable
            // target — escalate it, never count it as sent.
            if (!deliveryOutcome.delivered) {
              const reason = deliveryOutcome.reason ?? 'delivery was not accepted';
              console.warn(`[review-verdict-feedback] Could not message ${target.agentId}; feedback file remains available: ${reason}`);
              await reportUndelivered(`Feedback delivery to ${target.agentId} failed: ${reason}`);
            } else {
            agentMessageSent = true;
            // A send that looked lost and did arrive is `deduplicated` here, and not journaled yet.
            if (dedupKey && !feedbackAlreadyDelivered(workspacePath, dedupKey)) {
              recordFeedbackDelivered(workspacePath, {
                issueId, kind: 'review', dedupKey, agentId: target.agentId, source: 'review-verdict-feedback',
                details: blockerData,
              });
            }
            if (deliveryOutcome.deduplicated && dedupKey) {
              await noteSuppressedReviewDelivery(issueId, dedupKey, fileResult.filePath, workspacePath);
            } else if (dedupKey) {
              suppressedReviewFeedbackDeliveries.delete(dedupKey);
            }
            // PAN-3074, re-pointed by PAN-3917: a fresh (non-deduplicated)
            // delivery already reset the counter above. There is no stored
            // feedback-delivery stuck flag left to clear here.
            }
          } catch (err) {
            // PAN-2228: a resolved-but-unreachable target is a real delivery failure,
            // not a shrug. Surface it as needs-you so the stall is visible instead of
            // the issue silently parking with an unread feedback file.
            const reason = err instanceof Error ? err.message : String(err);
            console.warn(`[review-verdict-feedback] Could not message ${target.agentId}; feedback file remains available: ${reason}`);
            await reportUndelivered(`Feedback delivery to ${target.agentId} failed: ${reason}`);
          }
        } else if ('waitsForMemory' in target && recordFeedbackWaiting(workspacePath, {
          issueId, kind: 'review', ...(dedupKey ? { dedupKey } : {}), message, reason: target.reason, source: 'review-verdict-feedback',
          details: { feedbackPath: fileResult.filePath, ...blockerData, ...(opts.slotItemId ? { slotItemId: opts.slotItemId } : {}) },
        })) {
          waitingReason = target.reason;
        } else {
          await reportUndelivered(target.reason);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[review-verdict-feedback] Could not resolve a feedback target for ${issueId}; feedback file remains available: ${reason}`);
        await reportUndelivered(`Could not resolve a feedback target: ${reason}`);
      }
    }
  } else if (!fileResult.success) {
    console.error(`[review-verdict-feedback] Failed to write feedback file for ${issueId}: ${fileResult.error}`);
    await reportUndelivered(`Could not write the review feedback file: ${fileResult.error ?? 'unknown error'}`);
  }

  return {
    feedbackPath: fileResult.filePath,
    synthesisPath: synthesis?.path,
    prCommentPosted,
    agentMessageSent,
    ...(undeliveredReason ? { undeliveredReason } : {}),
    ...(waitingReason ? { waitingReason } : {}),
  };
}
