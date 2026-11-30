import { Command } from 'commander';
import { ensureInternalToken, INTERNAL_TOKEN_HEADER } from '../../lib/internal-token.js';
import { callDashboard, isDashboardUnreachable } from './dashboard-call.js';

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

/**
 * `pan merge <id>`: merge an issue through the dashboard's merge door
 * (`POST /api/issues/:id/merge`, the Merge button's route), which runs the merge
 * gate and the post-merge lifecycle. It sends the internal token, which that
 * route requires (PAN-5717).
 */
export async function mergeIssueCommand(issueId: string, call: typeof callDashboard = callDashboard): Promise<void> {
  const normalizedIssueId = issueId.trim().toUpperCase();
  try {
    // Only an issue-shaped id posts, so a mistyped word (`pan merge help`) never reaches the merge door.
    if (!ISSUE_ID_SHAPE.test(normalizedIssueId)) {
      throw new Error(`'${issueId}' is not an issue id (expected PREFIX-123). To cancel an auto-merge: pan merge cancel <id>`);
    }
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
