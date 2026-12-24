/**
 * PAN-7274: the one way to report that feedback on an issue's change reached nobody.
 *
 * The report is a `feedback.undelivered` entry in the issue's pipeline journal, not a Needs-you
 * row. deacon-lite's `watchUndeliveredFeedback` (undelivered-feedback-patrol.ts) reads the entry,
 * tells the Flywheel, raises the row when nobody reacts, and takes it away once it is settled. A
 * row raised here would have nobody to take it away.
 *
 * An issue with no workspace has no journal. Then the row is raised at once, as before.
 */
import { existsSync } from 'node:fs';

import { recordFeedbackUndelivered } from './feedback-delivery-record.js';
import { surfaceIssueFeedbackNeedsYou } from './feedback-target.js';

type UndeliveredEntry = Parameters<typeof recordFeedbackUndelivered>[1];

export async function reportUndeliveredFeedback(
  workspacePath: string | undefined,
  entry: UndeliveredEntry,
  /** Extra details for the row raised when there is no journal. */
  rowDetails: Record<string, unknown> = {},
): Promise<void> {
  if (workspacePath && existsSync(workspacePath)) {
    recordFeedbackUndelivered(workspacePath, entry);
    console.warn(`[undelivered-feedback] ${entry.issueId}: ${entry.reason}`);
    return;
  }
  await surfaceIssueFeedbackNeedsYou(entry.issueId, entry.reason, { ...entry.details, ...rowDetails });
}
