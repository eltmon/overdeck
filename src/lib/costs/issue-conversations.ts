import { isFlywheelConversationName } from '../flywheel/constants.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';

/**
 * PAN-6829: the sessions (`conv-<name>`) of the conversations whose cost is
 * recorded on an issue. A conversation that starts as a plain chat and then
 * works on an issue has no issue link, so its cost rows are the only record.
 * The Flywheel touches every issue it starts, so it is left out.
 */
export function listIssueCostConversations(issueId: string): string[] {
  const rows = getOverdeckDatabase()
    .prepare(`SELECT DISTINCT agent_id AS session FROM cost_events
      WHERE UPPER(issue_id) = ? AND agent_id LIKE 'conv-%' ORDER BY agent_id`)
    .all(issueId.toUpperCase()) as Array<{ session: string }>;
  return rows.map((row) => row.session).filter((session) => !isFlywheelConversationName(session));
}
