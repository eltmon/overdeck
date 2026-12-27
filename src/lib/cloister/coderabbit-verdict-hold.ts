/**
 * PAN-6464: whether a review verdict must wait for CodeRabbit.
 *
 * An approval is bound to a head, so any push after it discards the approval
 * and starts verification, CI and review again. `holdApprovalForCodeRabbit`
 * is the door `pan admin specialists done review --status passed` calls
 * before it records a verdict: while CodeRabbit is still reviewing the head,
 * or has posted findings the reviewer has not seen, it answers a hold instead,
 * so the caller can wait or fold the findings into its report before trying
 * again. It never gates anything on its own — CodeRabbit stays advisory, and
 * any failure to read or write answers `{ hold: false }` rather than risk
 * blocking a verdict forever.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { PAN_DIRNAME } from '../pan-dir/types.js';
import { runGh } from '../github-quota/run-gh.js';
import {
  COMMENTS_MAX_BUFFER,
  fetchCodeRabbitHeadStatus,
  fetchCodeRabbitHeadThreads,
  type CodeRabbitFinding,
  type CodeRabbitThread,
  type GhRunner,
} from './coderabbit-ingestion.js';

/** FR-2: the total wait, from the first hold of one review attempt. */
export const VERDICT_HOLD_MAX_MS = 10 * 60_000;
/** FR-1: the most one command waits; agents' shells cut a command off at about 2 minutes. */
export const VERDICT_HOLD_SLICE_MS = 60_000;
/** NFR-2: the status poll interval. The CLI holds no GitHub state to wait on, so it asks at most once a minute (PAN-7396). */
export const VERDICT_HOLD_POLL_MS = 60_000;

const HOLD_STATE_FILENAME = 'coderabbit-hold.json';
/** Must not end in `.md`: `review-convergence.ts` counts every `.md` in the run dir, `synthesis.md` aside, as a reviewer report. */
const FINDINGS_FILENAME = 'coderabbit-findings.txt';

export interface VerdictHoldInput {
  workspacePath: string;
  runId: string | undefined;
  repo: string;
  prNumber: number;
  headSha: string;
}

export type VerdictHold =
  | { hold: false; reason: string }
  | { hold: true; kind: 'waiting' | 'findings'; message: string };

export interface VerdictHoldDeps {
  gh?: GhRunner;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

interface CodeRabbitHoldState {
  attempt: string;
  firstHeldAt?: string;
  shownThreadIds: number[];
}

interface ReviewContextForHold {
  generatedAt: string;
  codeRabbitFindings: CodeRabbitFinding[];
}

const GH_TIMEOUT_MS = 20_000;
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readReviewContext(reviewDir: string): ReviewContextForHold | null {
  try {
    const parsed = JSON.parse(readFileSync(join(reviewDir, 'context.json'), 'utf-8')) as {
      generatedAt?: unknown;
      codeRabbitFindings?: unknown;
    };
    if (typeof parsed.generatedAt !== 'string') return null;
    const findings = Array.isArray(parsed.codeRabbitFindings) ? parsed.codeRabbitFindings as CodeRabbitFinding[] : [];
    return { generatedAt: parsed.generatedAt, codeRabbitFindings: findings };
  } catch {
    return null;
  }
}

/** Missing, unreadable, or naming another attempt: a fresh `{ attempt, shownThreadIds: [] }` (no disk read error reaches the caller). */
function readHoldState(reviewDir: string, attempt: string): CodeRabbitHoldState {
  try {
    const parsed = JSON.parse(readFileSync(join(reviewDir, HOLD_STATE_FILENAME), 'utf-8')) as Partial<CodeRabbitHoldState>;
    if (parsed.attempt === attempt) {
      return {
        attempt,
        ...(typeof parsed.firstHeldAt === 'string' ? { firstHeldAt: parsed.firstHeldAt } : {}),
        shownThreadIds: Array.isArray(parsed.shownThreadIds) ? parsed.shownThreadIds.filter((id) => typeof id === 'number') : [],
      };
    }
  } catch {
    // Missing or unreadable: fall through to a fresh state below.
  }
  return { attempt, shownThreadIds: [] };
}

/** Returns false (never throws) when the state could not be written — the 10-minute limit could never be reached otherwise. */
function writeHoldState(reviewDir: string, state: CodeRabbitHoldState): boolean {
  try {
    mkdirSync(reviewDir, { recursive: true });
    writeFileSync(join(reviewDir, HOLD_STATE_FILENAME), `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

function writeFindingsFile(reviewDir: string, threads: readonly CodeRabbitThread[]): string | null {
  const path = join(reviewDir, FINDINGS_FILENAME);
  const body = threads.map((thread) => {
    const where = thread.path ? `${thread.path}${typeof thread.line === 'number' ? `:${thread.line}` : ''}` : '(no file)';
    return [
      `## ${thread.severity ? `[${thread.severity}] ` : ''}${thread.title}`,
      where,
      thread.url ?? '',
      '',
    ].join('\n');
  }).join('\n');
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, 'utf-8');
    return path;
  } catch {
    return null;
  }
}

function head8(headSha: string): string {
  return headSha.slice(0, 8);
}

/** Never throws: any failure answers `{ hold: false }`. */
export async function holdApprovalForCodeRabbit(input: VerdictHoldInput, deps: VerdictHoldDeps = {}): Promise<VerdictHold> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const log = deps.log ?? (() => {});

  try {
    if (!input.runId) return { hold: false, reason: 'no-run-id' };
    if (!/^[0-9a-f]{40}$/i.test(input.headSha)) return { hold: false, reason: 'invalid-head-sha' };

    const reviewDir = join(input.workspacePath, PAN_DIRNAME, 'review', input.runId);
    const context = readReviewContext(reviewDir);
    if (!context) return { hold: false, reason: 'no-context' };

    const holdState = readHoldState(reviewDir, context.generatedAt);
    const sliceStartedAt = now();
    const firstHeldAt = holdState.firstHeldAt ? Date.parse(holdState.firstHeldAt) : sliceStartedAt;
    if (!Number.isFinite(firstHeldAt)) return { hold: false, reason: 'invalid-hold-time' };
    const attemptDeadline = firstHeldAt + VERDICT_HOLD_MAX_MS;
    const deadline = Math.min(sliceStartedAt + VERDICT_HOLD_SLICE_MS, attemptDeadline);
    const gh: GhRunner = deps.gh ?? (async (args, pick) => {
      const timeout = Math.min(GH_TIMEOUT_MS, deadline - now());
      if (timeout <= 0) throw new Error('CodeRabbit read deadline reached');
      return (await runGh(args, { caller: 'review', timeout, maxBuffer: COMMENTS_MAX_BUFFER, pick })).stdout;
    });

    let polled = false;
    for (;;) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        if (now() >= attemptDeadline) return { hold: false, reason: 'max-wait-reached' };
        const remainingMin = Math.max(1, Math.ceil((attemptDeadline - now()) / 60_000));
        return {
          hold: true,
          kind: 'waiting',
          message: `Verdict not recorded yet: CodeRabbit is still reviewing ${head8(input.headSha)}. `
            + `Run the same command again now; it does the waiting for you. `
            + `Overdeck stops waiting ${remainingMin} min from now at the latest.`,
        };
      }
      // Do not start a final poll that cannot fit its request timeout.
      if (polled && remaining < GH_TIMEOUT_MS) {
        await sleep(remaining);
        continue;
      }

      let status;
      try {
        status = await fetchCodeRabbitHeadStatus(input.repo, input.headSha, gh);
      } catch (err) {
        log(`[coderabbit-verdict-hold] status read failed for ${input.headSha}: ${err instanceof Error ? err.message : String(err)}`);
        return { hold: false, reason: 'status-read-failed' };
      }

      if (status === 'absent' || status === 'not-reviewed') return { hold: false, reason: status };

      if (status === 'pending') {
        polled = true;
        if (!holdState.firstHeldAt) {
          holdState.firstHeldAt = new Date(firstHeldAt).toISOString();
          if (!writeHoldState(reviewDir, holdState)) return { hold: false, reason: 'hold-state-unwritable' };
        }
        const delay = Math.min(VERDICT_HOLD_POLL_MS, deadline - now());
        if (delay > 0) await sleep(delay);
        continue;
      }

      // completed
      let threads: CodeRabbitThread[];
      try {
        threads = await fetchCodeRabbitHeadThreads(input.repo, input.prNumber, input.headSha, gh);
      } catch (err) {
        log(`[coderabbit-verdict-hold] thread read failed for ${input.headSha}: ${err instanceof Error ? err.message : String(err)}`);
        return { hold: false, reason: 'threads-read-failed' };
      }
      const seenUrls = new Set(context.codeRabbitFindings.map((finding) => finding.url).filter((url): url is string => Boolean(url)));
      const shownIds = new Set(holdState.shownThreadIds);
      const unseen = threads.filter((thread) => !(thread.url && seenUrls.has(thread.url)) && !shownIds.has(thread.id));
      if (unseen.length === 0) return { hold: false, reason: 'no-new-findings' };

      const findingsPath = writeFindingsFile(reviewDir, unseen);
      if (!findingsPath) return { hold: false, reason: 'findings-write-failed' };
      const nextState: CodeRabbitHoldState = { ...holdState, shownThreadIds: [...holdState.shownThreadIds, ...unseen.map((thread) => thread.id)] };
      if (!writeHoldState(reviewDir, nextState)) return { hold: false, reason: 'hold-state-unwritable' };

      return {
        hold: true,
        kind: 'findings',
        message: `Verdict not recorded yet: CodeRabbit posted ${unseen.length} finding(s) on ${head8(input.headSha)} that this review has not seen. `
          + `Read ${findingsPath}. Check each one against the code and add it to your report, as blocking or as non-blocking with your reason. `
          + `Then run this command again: --status blocked if one is a blocker under roles/review.md, otherwise the same command.`,
      };
    }
  } catch (err) {
    log(`[coderabbit-verdict-hold] unexpected failure: ${err instanceof Error ? err.message : String(err)}`);
    return { hold: false, reason: 'unexpected-error' };
  }
}
