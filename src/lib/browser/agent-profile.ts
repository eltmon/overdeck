/**
 * Which browser profile (cookie jar) a tab an agent opens uses (PAN-6042 D-9).
 *
 * Agents get the built-in `agents` profile, apart from the operator's `default`
 * cookie jar. P8 (PAN-6044) adds per-owner profile resolution; once it is on
 * main, `agentProfileFor` takes P8's resolved profile when it is not `default`
 * (the `agent-profile` item). A tab in another profile is a foreign-profile tab:
 * an agent may use it only while a person has it open.
 */
import { AGENT_BROWSER_PROFILE_ID, type BrowserTabOwner } from '@overdeck/contracts';

export function agentProfileFor(_owner: BrowserTabOwner): string {
  return AGENT_BROWSER_PROFILE_ID;
}

/** Whether a tab's profile differs from the one agents of its owner use. */
export function isForeignProfileTab(tab: { readonly owner: BrowserTabOwner; readonly profileId: string }): boolean {
  return tab.profileId !== agentProfileFor(tab.owner);
}
