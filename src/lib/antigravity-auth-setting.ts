/**
 * Save the Antigravity auth setting (PAN-6434 D13): `models.providers.google.antigravity_auth`
 * in `${OVERDECK_HOME}/config.yaml`, one of `google-sign-in | api-key | agent-platform`, or
 * removed for `auto` (automatic order: sign-in, then key, then Agent Platform).
 *
 * The write runs in the settings write queue and re-reads config.yaml inside it, so it never
 * interleaves with a Settings save. A scalar `google: true|false` becomes `{ enabled: <bool> }`
 * first; every other key and comment in the file survives. The write is atomic (0600 temp file
 * renamed over config.yaml). The config cache is cleared afterwards, so the next Settings save
 * copies the new value (`providerConfigForSave` carries `antigravityAuth` from the loaded config).
 * `settings-api.ts` must never import this module (lint:circular).
 */
import { join } from 'node:path';
import { isMap, isScalar, parseDocument } from 'yaml';

import { clearConfigCache } from './config-yaml.js';
import type { AntigravityAuthSetting } from './config-yaml/schema.js';
import { getOverdeckHome } from './paths.js';
import { readConfigText, writeConfigTextAtomic } from './plan-usage/config-write.js';
import { runSettingsWriteSerialized } from './settings-api.js';

export type AntigravityAuthMode = 'auto' | AntigravityAuthSetting;

export const ANTIGRAVITY_AUTH_MODES: readonly AntigravityAuthMode[] = ['auto', 'google-sign-in', 'api-key', 'agent-platform'];

export function isAntigravityAuthMode(value: unknown): value is AntigravityAuthMode {
  return typeof value === 'string' && (ANTIGRAVITY_AUTH_MODES as readonly string[]).includes(value);
}

const GOOGLE_PATH = ['models', 'providers', 'google'] as const;

/** Write (or, for `auto`, remove) models.providers.google.antigravity_auth. */
export async function saveAntigravityAuthSetting(mode: AntigravityAuthMode): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const path = join(getOverdeckHome(), 'config.yaml');
    const doc = parseDocument(await readConfigText(path));
    if (doc.contents === null) doc.contents = parseDocument('{}\n').contents;
    const google = doc.getIn(GOOGLE_PATH, true);
    if (mode === 'auto') {
      if (!isMap(google)) return;
      google.delete('antigravity_auth');
    } else {
      // `google: true` (or false) is shorthand for { enabled: <bool> }; keep that value.
      if (isScalar(google)) doc.setIn(GOOGLE_PATH, doc.createNode({ enabled: google.value === true }));
      doc.setIn([...GOOGLE_PATH, 'antigravity_auth'], mode);
    }
    // config.yaml may hold API keys: an atomic 0600 write, never a partial file.
    await writeConfigTextAtomic(path, doc.toString({ lineWidth: 120 }));
    clearConfigCache();
  });
}
