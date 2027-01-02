/**
 * PAN-8472: the direct fixes (strikes) that a person merged with the Merge
 * button in Overdeck, in `overdeck.db` (`strike_person_merges`).
 *
 * Their click is the decision that a review would have given, so the close-out
 * does not ask for it again (DoD row 1). The pipeline journal cannot hold this:
 * the agent that wrote the strike can write the journal.
 */
import { getOverdeckDatabase } from '../overdeck/infra.js';

/**
 * Record the merge of a strike's pull request, when a person started it. Never
 * throws: the merge has happened, and a missing record only makes the close-out
 * ask the operator.
 */
export function noteStrikeMergedByPerson(
  issueId: string,
  request: { kind: string; byPerson?: true },
  prNumber: number | null | undefined,
): void {
  if (request.kind !== 'strike' || !request.byPerson || !prNumber) return;
  try {
    getOverdeckDatabase()
      .prepare('INSERT INTO strike_person_merges (issue_id, pr_number, recorded_at) VALUES (?, ?, ?)')
      .run(issueId.toUpperCase(), prNumber, Date.now());
  } catch (error) {
    console.warn(`[strike-merge] ${issueId}: could not record that a person merged #${prNumber}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Whether a person merged this pull request of the issue's strike. False when the record cannot be read. */
export function strikeMergedByPerson(issueId: string, prNumber: number): boolean {
  try {
    return getOverdeckDatabase()
      .prepare('SELECT 1 FROM strike_person_merges WHERE issue_id = ? AND pr_number = ?')
      .get(issueId.toUpperCase(), prNumber) !== undefined;
  } catch {
    return false;
  }
}
