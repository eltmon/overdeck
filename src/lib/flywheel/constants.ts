/**
 * Shared flywheel names (PAN-3964). The CLI, the dashboard server, and the
 * frontend all name the same conversation; none of them names a run.
 */

/** The one flywheel conversation. A second one would be a second orchestrator. */
export const FLYWHEEL_CONVERSATION_SESSION = 'conv-flywheel';

/** The skill the conversation runs. */
export const FLYWHEEL_SKILL_COMMAND = '/pan-flywheel';

/** Freshness thresholds for the last tick (v1 `getLastTickFreshness`). */
export const FLYWHEEL_FRESHNESS_LIVE_MS = 60_000;
export const FLYWHEEL_FRESHNESS_BREATHING_MS = 20 * 60_000;

// PAN-3964 renamed the Flywheel conversation from flywheel-orchestrator to
// conv-flywheel; retired runs get renamed again with a ~<suffix> by
// vacateConversationName (src/lib/overdeck/conversation-replace.ts).
/** The pre-PAN-3964 name of the Flywheel conversation. */
const LEGACY_FLYWHEEL_CONVERSATION = 'flywheel-orchestrator';

/** True for the Flywheel conversation, a retired run (`conv-flywheel~<suffix>`), or the legacy name. */
export function isFlywheelConversationName(name: string): boolean {
  return name === FLYWHEEL_CONVERSATION_SESSION
    || name.startsWith(`${FLYWHEEL_CONVERSATION_SESSION}~`)
    || name === LEGACY_FLYWHEEL_CONVERSATION;
}
