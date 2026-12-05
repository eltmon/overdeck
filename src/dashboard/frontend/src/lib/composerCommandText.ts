/**
 * PAN-6034 (D-7): which composer texts are commands the dashboard runs itself.
 *
 * A portable composer command (`/pan …`) is run by the dashboard, not sent to
 * the agent; the scheduler refuses the same pattern. A conversation-only
 * command acts on the conversation it is typed in, so Home, which has no
 * conversation yet, cannot run it.
 */
const PORTABLE_COMPOSER_COMMAND = /^\/pan(?:\s|$)/i;
const CONVERSATION_ONLY_COMMAND = /^\/(?:handoff|pan-handoff|pan\s+handoff|pan\s+fork)(?:\s|$)/i;

export function isPortableComposerCommand(text: string): boolean {
  return PORTABLE_COMPOSER_COMMAND.test(text);
}

export function isConversationOnlyCommand(text: string): boolean {
  return CONVERSATION_ONLY_COMMAND.test(text);
}
