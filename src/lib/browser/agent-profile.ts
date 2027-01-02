/**
 * Which browser profile (cookie jar) a tab an agent opens uses (PAN-6042 D-9, CP-P8 path A).
 *
 * P8 (PAN-6044) resolves a profile per owner: a binding, the project's or workspace's managed
 * profile under `browser.profile_scope`, or the configured default. Agents use that profile
 * when it is not the operator's `default`; otherwise the built-in `agents` profile, so by
 * default an agent does not get the operator's sign-ins by accident. A tab in another profile is a
 * foreign-profile tab: an agent may use it only while a person has it open.
 */
import { AGENT_BROWSER_PROFILE_ID, DEFAULT_BROWSER_PROFILE_ID, type BrowserTabOwner } from '@overdeck/contracts';

import { resolveProfileForOwner } from './profile-resolution.js';

export type ResolveOwnerProfile = (owner: BrowserTabOwner) => Promise<string>;

export async function agentProfileFor(
  owner: BrowserTabOwner,
  resolve: ResolveOwnerProfile = (target) => resolveProfileForOwner(target),
): Promise<string> {
  const resolved = await resolve(owner).catch(() => DEFAULT_BROWSER_PROFILE_ID);
  return resolved === DEFAULT_BROWSER_PROFILE_ID ? AGENT_BROWSER_PROFILE_ID : resolved;
}

/** Whether a tab's profile differs from the one agents of its owner use. */
export function isForeignProfileTab(tab: { readonly profileId: string }, agentProfile: string): boolean {
  return tab.profileId !== agentProfile;
}
