import type { ReviewMode } from '../config-yaml.js';
import { createInFlightGuard } from './in-flight-guard.js';
import type { VerificationRunnerOutcome } from './verification-types.js';

type MaybePromise = void | Promise<void>;

export interface RequestReviewPipelineDeps {
  /** Calls `quickChecksPassed` when only the slow gates are left, once per head it verifies. */
  verify: (quickChecksPassed: () => void) => Promise<VerificationRunnerOutcome>;
  /** PAN-7335: the review that runs beside verification (`early-review.ts`). Without it, review starts after a pass. */
  earlyReview?: {
    start: () => Promise<void>;
    /** After a pass: true when this head already has its review. */
    settle: () => Promise<boolean>;
    stop: () => Promise<void>;
  };
  /**
   * PAN-4622: a resumed request's dispatch-time check, run after a pass and
   * before the push. `false` stops here; the check journals why.
   */
  confirmDispatch?: () => Promise<boolean>;
  pushBranch: () => Promise<void>;
  dispatchReview: () => Promise<void>;
  onVerificationFailed: (outcome: Extract<VerificationRunnerOutcome, { outcome: 'failed' }>) => MaybePromise;
  onVerificationError: (outcome: Extract<VerificationRunnerOutcome, { outcome: 'error' }>) => MaybePromise;
  onVerificationDeferred?: (outcome: Extract<VerificationRunnerOutcome, { outcome: 'deferred' }>) => MaybePromise;
  onError?: (error: unknown) => void;
}

export interface RequestReviewPipeline {
  start(issueId: string, deps: RequestReviewPipelineDeps): boolean;
  isInFlight(issueId: string): boolean;
  /** Run another door's review in the issue's place, so automatic requests join it. False, and nothing runs, when the place is taken. */
  hold(issueId: string, run: () => Promise<void>): boolean;
}

/**
 * Owns the verification → push → review continuation outside the initiating
 * HTTP request and coalesces repeated requests for the same issue.
 */
export function createRequestReviewPipeline(): RequestReviewPipeline {
  const guard = createInFlightGuard();

  return {
    start(issueId, deps) {
      return guard.run(issueId, async () => {
        // One start after the other: a head that moved replaces the reviewer of the old one.
        let starting: Promise<void> = Promise.resolve();
        const outcome = await deps.verify(() => {
          starting = starting.then(() => deps.earlyReview?.start());
        });
        await starting;
        if (outcome.outcome === 'failed') {
          await deps.earlyReview?.stop();
          await deps.onVerificationFailed(outcome);
          return;
        }
        if (outcome.outcome === 'error') {
          await deps.onVerificationError(outcome);
          return;
        }
        if (outcome.outcome === 'deferred') {
          await deps.onVerificationDeferred?.(outcome);
          return;
        }

        if (outcome.outcome === 'passed' && await deps.earlyReview?.settle()) return;
        if (deps.confirmDispatch && !await deps.confirmDispatch()) return;
        await deps.pushBranch();
        await deps.dispatchReview();
      }, deps.onError);
    },
    isInFlight(issueId) {
      return guard.isInFlight(issueId);
    },
    hold(issueId, run) {
      return guard.run(issueId, run);
    },
  };
}

/** Shared host-side pipeline so HTTP requests and durable intent recovery coalesce. */
export const requestReviewPipeline = createRequestReviewPipeline();

/** What a review-pipeline start did, for the caller to report. */
export type StartRequestReviewOutcome =
  | { started: true; remoteVmName?: string }
  | { started: false; reason: 'no-workspace' | 'already-running' | 'no-project' | 'deft-pipeline' }
  /**
   * PAN-7593: a pull request event for a commit that is being reviewed or has a verdict (`covered-commit.ts`),
   * or for an issue that has no pull request of its own because its project stays on this computer (PAN-8021).
   */
  | { started: false; reason: 'already-covered' }
  /**
   * `external-worktree` (PAN-7003): the recorded worktree is gone or on another branch.
   * `other-home` (PAN-7850): the dashboard of another home is responsible for the project, or nobody is yet,
   * because its tickets are kept apart from its code (PAN-8020).
   */
  | { started: false; reason: 'dirty-workspace' | 'external-worktree' | 'other-home'; error: string }
  /** PAN-7128: an operator-push issue whose push has not landed yet; `error` says what Overdeck waits for. */
  | { started: false; reason: 'awaiting-push'; error: string }
  /** PAN-7298: the review loop does not converge, and nobody asked for this round (`automatic-review-hold.ts`). */
  | { started: false; reason: 'not-converging'; error: string };

/** Who asked for the review — journalled as the `review.requested` source. */
export type RequestReviewSource = 'pan-done' | 'pan-review-request' | 'pan-unpause' | 'webhook' | 'deacon-lite' | 'api' | 'conflict-repair' | 'verification-adoption' | 'remote-reap' | 'merge-train' | 'stale-approval' | 'operator-push';

/**
 * `resume` (PAN-4622, boot adoption only): the request was accepted before a
 * restart, so the door skips its dirty-tree refusal and checks head and tree
 * at dispatch time instead (`verification-resume-dispatch.ts`).
 * `overdeckInitiated` (PAN-5925): Overdeck itself made the request (deacon-lite's
 * re-request, proven by the internal token, never by the body's `source`), so
 * the door does not count the issue's own uncommitted continue file as dirt.
 * `reviewMode` and `operatorRequested` go to the reviewer it starts (`spawnReviewRoleForIssue`).
 */
export type RequestReviewStartOptions = { note?: string; source?: RequestReviewSource; onReviewSpawned?: () => void; resume?: boolean; overdeckInitiated?: boolean; reviewMode?: ReviewMode; operatorRequested?: boolean };

export type RequestReviewStarter = (
  issueId: string,
  options?: RequestReviewStartOptions,
) => Promise<StartRequestReviewOutcome | { started: false; reason: 'circuit-breaker' }>;

let requestReviewStarter: RequestReviewStarter | null = null;

/**
 * The dashboard's review route owns the workspace resolution, the dirty-tree
 * refusal and the verification continuation, and registers that door here at
 * module load (the same seam shape as `registerLivenessHeartbeatLookup`). The
 * GitHub webhook handler lives in `src/lib/` and must not import a dashboard
 * route — it asks for the registered starter instead, and does nothing when
 * the process it runs in never loaded the routes.
 */
export function registerRequestReviewStarter(starter: RequestReviewStarter | null): void {
  requestReviewStarter = starter;
}

export function getRequestReviewStarter(): RequestReviewStarter | null {
  return requestReviewStarter;
}

/** What the guarded review request did (PAN-3911). */
export type GuardedReviewRequestOutcome =
  /** PAN-5868: `message` is the whole refusal, naming an open follow-up PR on another branch. */
  | { kind: 'already-merged'; message: string }
  /** PAN-5868: the issue merged, and whether it has an open follow-up PR could not be read. */
  | { kind: 'follow-up-unreadable'; error: string }
  /** PAN-7396: whether the issue has a pull request could not be read. */
  | { kind: 'pull-request-unreadable'; error: string }
  | { kind: 'already-passed' }
  | { kind: 'tests-requeued' }
  | { kind: 'circuit-breaker'; autoRequeueCount: number }
  | { kind: 'no-workspace' }
  | { kind: 'dirty-workspace' | 'external-worktree' | 'other-home'; error: string }
  /** PAN-7128: the operator has not pushed the branch yet. */
  | { kind: 'awaiting-push'; error: string }
  /** PAN-7298: an automatic round of a loop that does not converge. */
  | { kind: 'not-converging'; error: string }
  | { kind: 'already-covered' }
  | { kind: 'no-project'; autoRequeueCount: number }
  | { kind: 'already-running' }
  /** PAN-4820: the issue runs on Deft's pipeline; Overdeck review is off. */
  | { kind: 'deft-pipeline' }
  | { kind: 'started'; autoRequeueCount: number; remoteVmName?: string };

export type GuardedReviewRequester = (
  issueId: string,
  /** `overdeckInitiated`: see `RequestReviewStartOptions` (PAN-5925). */
  options: { message?: string; source: RequestReviewSource; overdeckInitiated?: boolean },
) => Promise<GuardedReviewRequestOutcome>;

let guardedReviewRequester: GuardedReviewRequester | null = null;

/**
 * The guarded review request (`POST /api/review/:issueId/request` without
 * `force` or `nudge`: merged check, approved-head check, re-request breaker),
 * registered by the review route at module load so other dashboard routes
 * (the Unpause route) reach it without importing a route module.
 */
export function registerGuardedReviewRequester(requester: GuardedReviewRequester | null): void {
  guardedReviewRequester = requester;
}

export function getGuardedReviewRequester(): GuardedReviewRequester | null {
  return guardedReviewRequester;
}
