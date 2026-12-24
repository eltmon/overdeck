/**
 * PAN-7298: the Flywheel's one line about a review loop that does not converge.
 * The relay journals the blockers that came back with the verdict's delivery;
 * the deacon sends the line, because the relay runs in the reviewer's process.
 */
import type { ActivityEmitOutcome, EmitActivityOptions } from '../activity-logger.js';
import { repeatedBlockersOf } from './automatic-review-hold.js';
import type { PipelineJournalEntry } from './pipeline-journal.js';

/** The part of the undelivered-feedback patrol's dependencies this needs. */
export interface RepeatedBlockerNoticeDeps {
  flywheelRunning: () => Promise<boolean>;
  tellFlywheel: (message: string) => Promise<void>;
  emitOnce: (row: EmitActivityOptions & { id: string }, onceKey: string) => Promise<ActivityEmitOutcome>;
}

/** Entries this process has told about, or found told: the event store is asked once per entry. */
const toldEntries = new Set<string>();

/** Test seam: forget what was told. */
export function __resetRepeatedBlockerNoticeForTests(): void {
  toldEntries.clear();
}

/** Tells a running Flywheel once per verdict, while it is the issue's newest one. Returns the log lines; never throws. */
export async function tellFlywheelOfRepeatedBlockers(
  issueId: string,
  entries: readonly PipelineJournalEntry[],
  oldestMs: number,
  deps: RepeatedBlockerNoticeDeps,
): Promise<string[]> {
  const verdictAt = entries.findLastIndex((entry) => entry.type === 'review.verdict');
  const entry = entries.slice(verdictAt + 1).findLast((later) => repeatedBlockersOf(later).length > 0);
  if (!entry || !(Date.parse(entry.at) >= oldestMs)) return [];
  const id = `review-not-converging:${issueId}:${entry.at}`;
  if (toldEntries.has(id)) return [];

  const which = repeatedBlockersOf(entry).map((heading) => `"${heading}"`).join(', ');
  const message = `${issueId}: the review found the same blocker again after its author was told: ${which}. ${entry.type === 'feedback.delivered' ? 'The author has the new verdict' : 'The new verdict has not reached the author yet'}; Overdeck starts no further round by itself.`;
  try {
    if (!(await deps.flywheelRunning())) return [];
    // The key is spent before the message goes out, so a failing delivery is not repeated every minute.
    const outcome = await deps.emitOnce({ id, source: 'cloister', level: 'warn', audience: 'timeline', issueId, message }, id);
    if (outcome === 'failed') return [];
    toldEntries.add(id);
    if (outcome === 'duplicate') return [];
    await deps.tellFlywheel(`[Deacon] ${message}`);
    return [`watchUndeliveredFeedback: told the Flywheel that the review of ${issueId} does not converge`];
  } catch (err) {
    return [`watchUndeliveredFeedback: could not tell the Flywheel that the review of ${issueId} does not converge: ${err instanceof Error ? err.message : String(err)}`];
  }
}
