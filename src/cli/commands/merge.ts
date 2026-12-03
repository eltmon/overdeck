import { Command } from 'commander';
import { ensureInternalToken, INTERNAL_TOKEN_HEADER } from '../../lib/internal-token.js';
import { callDashboard, isConnectionRefused, isDashboardUnreachable } from './dashboard-call.js';

function dashboardBaseUrl(): string {
  return (process.env.OVERDECK_DASHBOARD_URL || process.env.DASHBOARD_URL || 'http://localhost:3011').replace(/\/$/, '');
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const payload = await response.json() as { error?: unknown };
    if (typeof payload.error === 'string') return payload.error;
  } catch {
    try {
      const text = await response.text();
      if (text.trim()) return text.trim();
    } catch {
      return `Dashboard returned HTTP ${response.status}`;
    }
  }
  return `Dashboard returned HTTP ${response.status}`;
}

export async function mergeCancelCommand(issueId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const normalizedIssueId = issueId.trim().toUpperCase();
  try {
    if (!normalizedIssueId) throw new Error('Issue ID is required');

    const res = await fetchImpl(`${dashboardBaseUrl()}/api/merge-train/auto-merge/${encodeURIComponent(normalizedIssueId)}`, {
      method: 'DELETE',
      headers: {
        [INTERNAL_TOKEN_HEADER]: ensureInternalToken(),
      },
    });

    if (res.ok) {
      const payload = await res.json() as { remainingActionable?: unknown };
      const remainingActionable = typeof payload.remainingActionable === 'number'
        ? payload.remainingActionable
        : 0;
      if (remainingActionable > 0) {
        console.log(`Cancelled auto-merge for ${normalizedIssueId} (${remainingActionable} actionable row(s) remain — re-run 'pan merge cancel ${normalizedIssueId}' to clear the next one)`);
      } else {
        console.log(`Cancelled auto-merge for ${normalizedIssueId}`);
      }
      return;
    }

    console.error(await readErrorMessage(res));
    process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const ISSUE_ID_SHAPE = /^[A-Z][A-Z0-9]*-\d+$/;

/** PAN-5809: how `pan merge` follows a merge whose request got no answer. */
export const MERGE_FOLLOW_INTERVAL_MS = 5_000;
/** The longest it follows a run that is still queued, merging or verifying. */
export const MERGE_FOLLOW_LIMIT_MS = 20 * 60_000;
/** How long it waits for a run to appear (or reappear) before calling the outcome unknown. */
export const MERGE_FOLLOW_NO_RUN_LIMIT_MS = 2 * 60_000;
const MERGE_FOLLOW_REQUEST_TIMEOUT_MS = 30_000;

/** The server's in-memory merge run, as `GET /api/merge-queue` lists it. */
interface FollowedMergeRun {
  issueId?: unknown;
  phase?: unknown;
  step?: unknown;
  notes?: unknown;
  updatedAt?: unknown;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** This issue's merge run from `GET /api/merge-queue`; `undefined` when the read itself failed. */
async function readMergeRun(issueId: string, call: typeof callDashboard): Promise<FollowedMergeRun | null | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MERGE_FOLLOW_REQUEST_TIMEOUT_MS);
  try {
    const res = await call('/api/merge-queue', { method: 'GET', signal: controller.signal });
    if (!res.ok) return undefined;
    const payload = await res.json() as { runs?: unknown };
    if (!Array.isArray(payload.runs)) return undefined;
    const runs = payload.runs as FollowedMergeRun[];
    return runs.find(run => typeof run.issueId === 'string' && run.issueId.toUpperCase() === issueId) ?? null;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * PAN-5809: the merge request got no answer, but the dashboard may have
 * received it — a busy dashboard runs the merge gate inside the request and
 * can outlast the client. Follow the server's merge run (`GET /api/merge-queue`,
 * the run map behind the dashboard's step tracker) to a bounded conclusion.
 * A `merged` or `failed` run counts only when it changed after this request
 * started, so an earlier attempt's outcome is never reported as this one's.
 */
async function followMergeRun(issueId: string, requestStartedAt: number, call: typeof callDashboard): Promise<void> {
  const deadline = Date.now() + MERGE_FOLLOW_LIMIT_MS;
  let lastRunSeenAt = Date.now();
  let lastInFlight: FollowedMergeRun | null = null;
  while (Date.now() < deadline) {
    await sleep(MERGE_FOLLOW_INTERVAL_MS);
    const run = await readMergeRun(issueId, call);
    if (run !== undefined) {
      const updatedAt = typeof run?.updatedAt === 'string' ? Date.parse(run.updatedAt) : Number.NaN;
      const fresh = Number.isFinite(updatedAt) && updatedAt >= requestStartedAt;
      if (run?.phase === 'merged' && fresh) {
        console.log(`Merged ${issueId}`);
        return;
      }
      if (run?.phase === 'failed' && fresh) {
        console.error(`Merge failed for ${issueId}: ${typeof run.notes === 'string' && run.notes ? run.notes : 'no reason recorded'}`);
        process.exitCode = 1;
        return;
      }
      if (run?.phase === 'queued' || run?.phase === 'merging' || run?.phase === 'verifying') {
        lastRunSeenAt = Date.now();
        lastInFlight = run;
        continue;
      }
    }
    // A poll the dashboard did not answer counts toward the same bound as a missing run.
    if (Date.now() - lastRunSeenAt >= MERGE_FOLLOW_NO_RUN_LIMIT_MS) {
      console.error(run === undefined
        ? `The dashboard has not answered about ${issueId} for ${MERGE_FOLLOW_NO_RUN_LIMIT_MS / 60_000} minutes, so the outcome of the merge is unknown. ` +
          `Check the issue on the dashboard or with 'pan show ${issueId}' before running pan merge again.`
        : `No merge run for ${issueId} is on the dashboard, so the outcome is unknown: the merge may have been refused before it started, ` +
          `or the dashboard restarted. Check the issue on the dashboard or with 'pan show ${issueId}'.`);
      process.exitCode = 1;
      return;
    }
  }
  const where = lastInFlight
    ? `still ${String(lastInFlight.phase)}${typeof lastInFlight.step === 'string' ? ` (${lastInFlight.step})` : ''}`
    : 'not finished';
  console.error(`The merge of ${issueId} is ${where} after ${MERGE_FOLLOW_LIMIT_MS / 60_000} minutes; follow it on the dashboard.`);
  process.exitCode = 1;
}

/**
 * `pan merge <id>`: merge an issue through the dashboard's merge door
 * (`POST /api/issues/:id/merge`, the Merge button's route), which runs the merge
 * gate and the post-merge lifecycle. It sends the internal token, which that
 * route requires (PAN-5717).
 */
export async function mergeIssueCommand(issueId: string, call: typeof callDashboard = callDashboard): Promise<void> {
  const normalizedIssueId = issueId.trim().toUpperCase();
  let requestStartedAt: number | null = null;
  try {
    // Only an issue-shaped id posts, so a mistyped word (`pan merge help`) never reaches the merge door.
    if (!ISSUE_ID_SHAPE.test(normalizedIssueId)) {
      throw new Error(`'${issueId}' is not an issue id (expected PREFIX-123). To cancel an auto-merge: pan merge cancel <id>`);
    }
    requestStartedAt = Date.now();
    const res = await call(`/api/issues/${encodeURIComponent(normalizedIssueId)}/merge`, { method: 'POST', body: {} });
    const payload = await res.json().catch(() => ({})) as { success?: unknown; message?: unknown; error?: unknown };
    if (res.ok && payload.success !== false) {
      console.log(typeof payload.message === 'string' ? payload.message : `Merge started for ${normalizedIssueId}`);
      return;
    }
    const reason = typeof payload.error === 'string' ? payload.error
      : typeof payload.message === 'string' ? payload.message
      : `Dashboard returned HTTP ${res.status}`;
    console.error(`Merge refused for ${normalizedIssueId}: ${reason}`);
    process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // PAN-5809: only a connection that was never made means the merge did not start.
    if (isDashboardUnreachable(error) && requestStartedAt !== null && !isConnectionRefused(error)) {
      console.log(
        `The merge request for ${normalizedIssueId} got no answer (${message}); the merge may still be running on the dashboard. ` +
        `Following it for up to ${MERGE_FOLLOW_LIMIT_MS / 60_000} minutes…`,
      );
      await followMergeRun(normalizedIssueId, requestStartedAt, call);
      return;
    }
    console.error(isDashboardUnreachable(error) ? `The dashboard is not reachable: ${message}` : message);
    process.exitCode = 1;
  }
}

export function registerMergeCommands(program: Command): void {
  const merge = program
    .command('merge')
    .description('Merge an issue through the dashboard merge door, or manage Flywheel auto-merge')
    .argument('[id]', 'issue to merge (runs the merge gate and the post-merge lifecycle)')
    // `pan merge PAN-9 cancel` must fail, not merge the PR its author meant to cancel.
    .allowExcessArguments(false)
    .action((id: string | undefined) => {
      if (!id) {
        merge.outputHelp({ error: true });
        process.exitCode = 1;
        return;
      }
      return mergeIssueCommand(id);
    });

  merge
    .command('cancel <id>')
    .description('Cancel a pending Flywheel auto-merge during its cooldown window')
    // Commander passes (arg, options, command) to the action handler; without
    // this wrapper the options object lands in mergeCancelCommand's fetchImpl
    // slot and every invocation dies with "fetchImpl is not a function" (PAN-3190).
    .action((id: string) => mergeCancelCommand(id));
}
