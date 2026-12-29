/** The dashboard address of the settings paths in a `pan` message (PAN-7826). */
import { findSettingsPaths, settingsPlaceHref } from '@overdeck/contracts';

import { getDashboardApiUrl } from '../lib/config.js';

/**
 * `… in Settings → Tracker Keys (http://localhost:3011/settings#tracker-keys)`.
 *
 * Only for a person at a terminal: an agent, a pipe and a file get the text unchanged, so this
 * computer's address does not reach a ticket or a chat. Do not use it for a text about the settings
 * of another machine.
 */
export function withSettingsAddress(text: string, stream: { readonly isTTY?: boolean }, baseUrl?: string): string {
  if (!stream.isTTY) return text;
  const ends = findSettingsPaths(text).flatMap(({ steps }) => steps.at(-1) ?? []);
  if (ends.length === 0) return text;
  const base = baseUrl ?? getDashboardApiUrl();
  let shown = '';
  let done = 0;
  for (const { end, id } of ends) {
    shown += `${text.slice(done, end)} (${base}${settingsPlaceHref(id)})`;
    done = end;
  }
  return shown + text.slice(done);
}
