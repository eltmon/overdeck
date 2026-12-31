/**
 * WebRTC for linked partitions (PAN-6047 D-3, PRD §3).
 *
 * A linked partition's traffic leaves through the linked machine's SOCKS proxy, but WebRTC would
 * still gather this machine's UDP candidates. Chromium honours the profile preference
 * `webrtc.ip_handling_policy: "disable_non_proxied_udp"` (the command-line flag has no effect,
 * §3), so before every launch of a linked partition the preference is merged into
 * `<partitionDir>/Default/Preferences`: every other key is kept, the write goes to
 * `Preferences.tmp` and is renamed into place, and an existing file that does not parse is renamed
 * `Preferences.corrupt-<ms>` and replaced by one holding only this key.
 */
import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

import { isObject, readProfilePreferences, writeProfilePreferences } from './profile-preferences.js';

export const WEBRTC_IP_HANDLING_POLICY = 'disable_non_proxied_udp';

export interface WebRtcPreferenceDeps {
  readonly now?: () => number;
}

/** Merges the WebRTC policy into the partition's `Default/Preferences`. */
export async function ensureWebRtcPreference(partitionDirectory: string, deps: WebRtcPreferenceDeps = {}): Promise<void> {
  const directory = join(partitionDirectory, 'Default');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await readProfilePreferences(partitionDirectory);
  let preferences: Record<string, unknown> = {};
  if (file.text !== null) {
    if (file.preferences) {
      preferences = file.preferences;
    } else {
      await rename(join(directory, 'Preferences'), join(directory, `Preferences.corrupt-${(deps.now ?? Date.now)()}`));
    }
  }
  const webrtc = isObject(preferences.webrtc) ? preferences.webrtc : {};
  const next = { ...preferences, webrtc: { ...webrtc, ip_handling_policy: WEBRTC_IP_HANDLING_POLICY } };
  await writeProfilePreferences(partitionDirectory, next);
}
