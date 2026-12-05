/**
 * plan-usage/preferred-accounts.ts — save the operator's pinned account
 * (PAN-6058, D-1).
 *
 * The usage drill-in's switch pins an account per provider in
 * `${OVERDECK_HOME}/config.yaml` at `usage.preferred_accounts.<provider>`
 * (an unmasked account key). Reset-first routing (`../cliproxy-routing.ts`)
 * ranks the pinned pool account first on every pool read, so a pin survives
 * the next `applyPoolRouting`, which a one-shot priority write would not.
 *
 * The write goes through the settings write queue, so it never interleaves
 * with a Settings save; that save keeps the key because it merges only the
 * `usage` keys it carries. `settings-api.ts` must never import this module
 * (lint:circular).
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

import { getOverdeckHome } from '../paths.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { invalidatePlanUsageConfig } from './config.js';

/** Save or clear one provider's pinned account in config.yaml (usage.preferred_accounts). */
export async function savePreferredAccount(provider: 'claude' | 'codex', accountKey: string | null): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const path = join(getOverdeckHome(), 'config.yaml');
    let text = '{}\n';
    try {
      const existing = await readFile(path, 'utf8');
      if (existing.trim() !== '') text = existing;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    const doc = parseDocument(text);
    if (doc.contents === null) doc.contents = parseDocument('{}\n').contents;
    doc.setIn(['usage', 'preferred_accounts', provider], accountKey);
    await writeFile(path, doc.toString({ lineWidth: 120 }), 'utf8');
    invalidatePlanUsageConfig();
  });
}
