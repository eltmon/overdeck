/**
 * PAN-7868: a message that starts with `/<enabled skill>` reaches the harness in the form it
 * understands (`$name` for Codex, a sentence for the others). It runs on the server, so pasted,
 * scheduled, queued, phone and Home messages are all covered.
 */
import {
  getHarnessBehavior,
  leadingSkillToken,
  rewriteLeadingSkill,
} from '@overdeck/contracts';

import type { RuntimeName } from '../runtimes/types.js';
import type { ConversationSkillScopeQuery } from '../skill-overrides/conversation-scope.js';

/**
 * The message in the harness's skill form, or as typed. The skill list is read only for a
 * message with a leading `/name`; a failed read never stops the message.
 */
export async function rewriteTypedSkill(message: string, harness: RuntimeName, scope: ConversationSkillScopeQuery): Promise<string> {
  const form = getHarnessBehavior(harness).capabilities.skillInvocation;
  if (form === null || form === 'slash') return message;
  const token = leadingSkillToken(message);
  if (token === null) return message;
  try {
    // Loaded lazily: it reaches agents.ts, and a static import can close an import cycle.
    const { listConversationSkillStates } = await import('../skill-overrides/conversation-scope.js');
    const { skills } = await listConversationSkillStates(scope);
    const skill = skills.find((candidate) => candidate.name === token.name);
    if (!skill?.enabled) return message;
    // The model never sees a user-invoked skill, so a sentence cannot start it.
    if (form === 'sentence' && skill.userInvoked) return message;
    return rewriteLeadingSkill(message, form);
  } catch (error) {
    console.warn(`[typed-skill] skill list unavailable, sending /${token.name} as typed:`, error);
    return message;
  }
}
