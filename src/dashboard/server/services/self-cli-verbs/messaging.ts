/** PAN-5754 WI-17: tell, ask, sync-main and review request. */
import { ALL_ISOLATED_ROLES, type SelfCliVerb } from './types.js';

export const VERBS: readonly SelfCliVerb[] = [
  // Positional 0 is the target agent or conversation, not the issue; the message is free text.
  // The target must be one the isolated-agent fence allows (isolatedTargetAllowed); --steer, which
  // interrupts the target's running turn, is not forwarded.
  { prefix: ['tell'], roles: ALL_ISOLATED_ROLES, positionals: 1, textTail: true, allowedTargetPositional: 0, flags: { 'when-limit-resets': 'switch', 'message-id': 'value' } },
  // ask is the pipeline roles' escalation channel: an isolated role cannot tell the Flywheel.
  { prefix: ['ask'], roles: ['work', 'strike', 'plan', 'review', 'test'], positionals: 1, issuePositional: 0, textTail: true, flags: { option: 'value', context: 'value', withdraw: 'switch' } },
  { prefix: ['sync-main'], roles: ['work', 'strike'], positionals: 1, issuePositional: 0, flags: {} },
  { prefix: ['review', 'request'], roles: ['work', 'strike'], positionals: 1, issuePositional: 0, flags: { message: 'value' }, aliases: { m: 'message' } },
];
