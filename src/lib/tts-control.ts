/**
 * tts-control.ts — the machine-wide TTS mute and the top-bar volume writer (PAN-6650).
 *
 * Global mute is one `app_settings` row, `tts.muted` ('1' = muted; '' or missing = not muted),
 * read fail-open like the notification pause (D2). It is not a config.yaml key, because the
 * Settings page's whole-document autosave would revert it.
 *
 * Volume stays `tts.volume` in config.yaml, which Settings → TTS already owns (D3). The top bar
 * writes only that key: one turn of the settings write queue re-reads config.yaml, edits it with
 * `yaml.parseDocument` (comments and unrelated keys survive) and writes it atomically.
 */

import { isMap, parseDocument } from 'yaml';

import { clearConfigCache, getGlobalConfigPath } from './config-yaml/load.js';
import { getSetting, setSetting } from './overdeck/control-settings.js';
import { readConfigText, writeConfigTextAtomic } from './plan-usage/config-write.js';
import { runSettingsWriteSerialized } from './settings-api.js';

export const TTS_MUTED_KEY = 'tts.muted';

/** True when global TTS mute is on. A failed read is "not muted" (fail open, like the notification pause). */
export function isTtsMuted(): boolean {
  try {
    return getSetting(TTS_MUTED_KEY) === '1';
  } catch (err) {
    console.warn('[tts-control] failed to read the mute state:', err);
    return false;
  }
}

/** Store the global mute ('1' when muted, '' when not). */
export function writeTtsMuted(muted: boolean): void {
  setSetting(TTS_MUTED_KEY, muted ? '1' : '');
}

/** Write only `tts.volume` in config.yaml, as one turn of the settings write queue. */
export async function writeTtsVolume(volume: number): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const path = getGlobalConfigPath();
    const doc = parseDocument(await readConfigText(path));
    if (doc.contents === null) doc.contents = parseDocument('{}\n').contents;
    if (!isMap(doc.get('tts'))) doc.set('tts', doc.createNode({}));
    doc.setIn(['tts', 'volume'], volume);
    await writeConfigTextAtomic(path, doc.toString({ lineWidth: 120 }));
    clearConfigCache();
  });
}
