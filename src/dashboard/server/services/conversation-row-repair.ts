/**
 * Boot repair for stale conversation rows (PAN-5804).
 *
 * Earlier versions never ended agent rows, and a zero-session tmux server froze
 * the conversation poll on Herdr hosts, so thousands of rows read `active` for
 * sessions that died weeks ago. Once per dashboard process, at the first tick
 * whose backend reads succeed, this pass ends every unarchived active row whose
 * session or harness is gone in that tick's liveness view.
 *
 * - It dates `ended_at` from the transcript's last write, never from `now`, so
 *   the activity feed's 24 h window does not fill with old rows.
 * - It skips rows inside the spawn grace, mid-respawn, with an in-flight fork,
 *   waiting for their first start (PAN-8169),
 *   and the Flywheel conversation: the Flywheel watchdog reads an `ended_at`
 *   before boot as "stopped before the reboot", so the conversation poll ends
 *   that row with `ended_at = now` instead.
 * - It ends nothing when the backend did not answer or the view cannot vouch
 *   for legacy tmux sessions; the poll tick retries on the next tick. A Herdr
 *   server proven dead (PAN-7053) is an answer: no pane outlived it, so after a
 *   host reboot the rows end and offer Resume even if Herdr cannot start.
 */
import { FLYWHEEL_CONVERSATION_SESSION } from '../../../lib/flywheel/constants.js';
import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import {
  listConversationLifecycleRows,
  markConversationRowsEnded,
  type ConversationLifecycleRow,
} from '../../../lib/overdeck/conversation-lifecycle-rows.js';
import {
  agentLaunchMs,
  lastTranscriptWriteMs,
  repairEndedAtMs,
} from '../../../lib/overdeck/conversation-row-timing.js';
import {
  HERDR_SPAWN_GRACE_PERIOD_MS,
  readConversationLivenessView,
  type ConversationLivenessView,
} from './conversation-liveness-view.js';
import { isRespawnPending } from './pending-respawn.js';

const READ_CONCURRENCY = 16;

export interface ConversationRowRepairResult {
  ran: boolean;
  ended: number;
  skipped?: 'backend-unanswered' | 'census-unknown';
}

export interface ConversationRowRepairDeps {
  readView: () => Promise<ConversationLivenessView | null>;
  listRows: () => ConversationLifecycleRow[];
  markEnded: (entries: readonly { name: string; endedAtMs: number }[]) => number;
  lastWriteMs: (tmuxSession: string) => Promise<number | null>;
  agentLaunchMs: (agentId: string) => Promise<number | null>;
  isRespawnPending: (tmuxSession: string) => boolean;
  now: () => number;
  log: (line: string) => void;
}

const defaultDeps: ConversationRowRepairDeps = {
  readView: () => readConversationLivenessView(true, { deadServerIsEmpty: true }),
  listRows: () => listConversationLifecycleRows({ scope: 'all', status: 'active' }),
  markEnded: markConversationRowsEnded,
  lastWriteMs: (tmuxSession) => lastTranscriptWriteMs(tmuxSession),
  agentLaunchMs: (agentId) => agentLaunchMs(agentId),
  isRespawnPending,
  now: Date.now,
  log: (line) => console.log(line),
};

/** The newest signal that a row's session was launched or attached, for the spawn grace. */
export function lastLaunchSignalMs(row: ConversationLifecycleRow, launchMs: number | null): number {
  return Math.max(row.createdAtMs, row.lastAttachedAtMs ?? 0, row.isAgentRow ? launchMs ?? 0 : 0);
}

export async function repairStaleConversationRows(
  overrides: Partial<ConversationRowRepairDeps> = {},
): Promise<ConversationRowRepairResult> {
  const deps = { ...defaultDeps, ...overrides };
  const view = await deps.readView();
  if (!view) return { ran: false, ended: 0, skipped: 'backend-unanswered' };
  if (!view.legacyKnown) return { ran: false, ended: 0, skipped: 'census-unknown' };

  const now = deps.now();
  const rows = deps.listRows();
  const candidates: ConversationLifecycleRow[] = [];
  for (const row of rows) {
    if (row.tmuxSession === FLYWHEEL_CONVERSATION_SESSION) continue;
    if (row.forkStatus && row.forkStatus !== 'failed') continue;
    if (row.awaitingStart) continue; // PAN-8169
    if (deps.isRespawnPending(row.tmuxSession)) continue;
    if (now - lastLaunchSignalMs(row, null) < HERDR_SPAWN_GRACE_PERIOD_MS) continue;
    if (view.sessionGone(row.tmuxSession) || await view.harnessGone(row.tmuxSession)) candidates.push(row);
  }

  const entries = (await withConcurrencyLimit(candidates.map((row) => async () => {
    // An agent relaunched into an old row is inside the grace by its state.json launch time.
    const launchMs = row.isAgentRow ? await deps.agentLaunchMs(row.tmuxSession) : null;
    if (now - lastLaunchSignalMs(row, launchMs) < HERDR_SPAWN_GRACE_PERIOD_MS) return null;
    return { row, endedAtMs: repairEndedAtMs(row, await deps.lastWriteMs(row.tmuxSession), now) };
  }), READ_CONCURRENCY)).filter((entry) => entry !== null);

  const ended = entries.length > 0
    ? deps.markEnded(entries.map(({ row, endedAtMs }) => ({ name: row.name, endedAtMs })))
    : 0;
  const agents = entries.filter(({ row }) => row.isAgentRow).length;
  deps.log(
    `[conversation-row-repair] ended ${ended} stale active row(s) ` +
      `(${agents} agent, ${entries.length - agents} conversation); kept ${rows.length - entries.length} live`,
  );
  return { ran: true, ended };
}
