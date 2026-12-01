/**
 * PAN-5786: the CLI half of the server's review verdict record.
 * `pan admin specialists done review` sends a polyrepo verdict to
 * `POST /api/review/:issueId/verdict-record` before it posts the verdict on
 * the forge; the dashboard reads and records the reviewed heads itself
 * (`recordReviewVerdict`).
 */
import { getInternalToken, INTERNAL_TOKEN_HEADER } from '../internal-token.js';
import type { ReviewRecordVerdict } from './review-run-records.js';

function internalDashboardOrigin(): string {
  const port = Number.parseInt(process.env['API_PORT'] ?? process.env['PORT'] ?? '3011', 10);
  return process.env['OVERDECK_INTERNAL_DASHBOARD_URL'] ?? `http://127.0.0.1:${port}`;
}

/**
 * What the dashboard did with the verdict: an approval's reviewed-heads
 * snapshot, a recorded rejection, or why nothing usable was recorded.
 */
export type VerdictRecordOutcome = { anchor: string } | { rejectionRecorded: true } | { unproven: string };

/**
 * Ask the dashboard to record a polyrepo review verdict. Never throws: an
 * unreachable dashboard or a refused record is an `unproven` reason, and the
 * merge then refuses until a new review.
 */
export async function recordVerdictThroughRoute(
  issueId: string,
  runId: string | null | undefined,
  verdict: ReviewRecordVerdict,
  dashboardOrigin = internalDashboardOrigin(),
): Promise<VerdictRecordOutcome> {
  if (!runId) return { unproven: 'the review run id is unknown, so the dashboard could not record the verdict against a dispatched run' };
  const internalToken = getInternalToken();
  try {
    const response = await fetch(new URL(`/api/review/${encodeURIComponent(issueId)}/verdict-record`, dashboardOrigin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: dashboardOrigin,
        ...(internalToken ? { [INTERNAL_TOKEN_HEADER]: internalToken } : {}),
      },
      body: JSON.stringify({ runId, verdict }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = await response.json().catch(() => ({})) as { anchor?: unknown; unproven?: unknown; reason?: unknown; error?: unknown; recorded?: unknown };
    if (typeof body.anchor === 'string' && body.anchor) return { anchor: body.anchor };
    if (typeof body.unproven === 'string') return { unproven: body.unproven };
    if (response.ok && verdict !== 'APPROVED' && body.recorded === true) return { rejectionRecorded: true };
    const why = typeof body.reason === 'string' ? body.reason : typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
    return { unproven: `the dashboard did not record the verdict: ${why}` };
  } catch (error) {
    return { unproven: `the dashboard could not be reached to record the verdict (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** `fe@<12> api@<12>`: an anchor's heads, shortened for a forge comment. */
export function formatReviewedHeads(anchor: string): string {
  return anchor.trim().split(/\s+/).map((token) => {
    const at = token.lastIndexOf('@');
    return at > 0 ? `${token.slice(0, at)}@${token.slice(at + 1, at + 13)}` : token;
  }).join(' ');
}
