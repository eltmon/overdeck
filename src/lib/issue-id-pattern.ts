/**
 * The one pattern for a Rally id (`US100`) inside a name Overdeck makes: a
 * workspace, branch, spec file, agent or container name (PAN-6605).
 *
 * A Rally id has no dash, so a reader that looks only for `PREFIX-123` loses
 * it. Each reader keeps its own dashed part and adds the Rally alternative
 * FIRST in its id group: `US100-2-factor` must read as `US100`, not `US100-2`.
 *
 * Imports nothing, so any module can use it without an import cycle.
 */

/** Feature, User Story, Defect, Task and Test Case. */
export const RALLY_TYPES = 'F|US|DE|TA|TC';

/** A Rally id in upper case; put it FIRST in an id group. With the `i` flag it also matches lower case. */
export const RALLY_ID = `(?:${RALLY_TYPES})\\d+(?![A-Za-z0-9])`;

/** The same for a pattern without the `i` flag that reads lower-case names. */
export const RALLY_ID_LOWER = `(?:${RALLY_TYPES.toLowerCase()})\\d+(?![A-Za-z0-9])`;

const WHOLE_RALLY_ID = new RegExp(`^(${RALLY_TYPES})\\d+$`, 'i');
const AGENT_NAME_RALLY_ID = new RegExp(`^(?:agent|planning|strike)-(${RALLY_ID})(?:-|$)`, 'i');

/** Whether the whole text is a Rally id, in any case. */
export function isRallyId(text: string): boolean {
  return WHOLE_RALLY_ID.test(text);
}

/** The Rally id (upper case) of an `agent-`, `planning-` or `strike-` session name, or null. */
export function rallyIdInAgentName(name: string): string | null {
  return AGENT_NAME_RALLY_ID.exec(name)?.[1]?.toUpperCase() ?? null;
}

/** Whether `issueId` is `PREFIX-…`, or a Rally id whose type is `prefix`. Any case. */
export function issueHasPrefix(issueId: string, prefix: string): boolean {
  const id = issueId.toUpperCase();
  const wanted = prefix.toUpperCase();
  return id.startsWith(`${wanted}-`) || WHOLE_RALLY_ID.exec(id)?.[1] === wanted;
}
