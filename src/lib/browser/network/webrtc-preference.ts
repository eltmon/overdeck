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
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const WEBRTC_IP_HANDLING_POLICY = 'disable_non_proxied_udp';

export interface WebRtcPreferenceDeps {
  readonly now?: () => number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Merges the WebRTC policy into the partition's `Default/Preferences`. */
export async function ensureWebRtcPreference(partitionDirectory: string, deps: WebRtcPreferenceDeps = {}): Promise<void> {
  const directory = join(partitionDirectory, 'Default');
  const file = join(directory, 'Preferences');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let preferences: Record<string, unknown> = {};
  let text: string | null = null;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (text !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (isObject(parsed)) {
      preferences = parsed;
    } else {
      await rename(file, join(directory, `Preferences.corrupt-${(deps.now ?? Date.now)()}`));
    }
  }
  const webrtc = isObject(preferences.webrtc) ? preferences.webrtc : {};
  const next = { ...preferences, webrtc: { ...webrtc, ip_handling_policy: WEBRTC_IP_HANDLING_POLICY } };
  const temporary = join(directory, 'Preferences.tmp');
  await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
  await rename(temporary, file);
}
