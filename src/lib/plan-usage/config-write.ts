/**
 * plan-usage/config-write.ts — writes `usage.access` and `usage.sources` (PAN-6055, D-6).
 *
 * Only the plan-usage admin routes write these two keys; the settings API
 * never returns them, so a Settings save cannot overwrite them (D-3). The
 * write runs as one turn of the settings write queue
 * (`runSettingsWriteSerialized`), re-reads `config.yaml` inside that turn and
 * edits it with `yaml.parseDocument`, so a concurrent Settings save and this
 * write both land, and every unrelated key and comment survives. The file is
 * written with mode 0600 (it may hold API keys), then the cached plan-usage
 * config is dropped so the service sees the change on its next tick.
 */

import { chmod, readFile, writeFile } from 'node:fs/promises';
import { isMap, parseDocument } from 'yaml';

import { getGlobalConfigPath } from '../config-yaml/load.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { invalidatePlanUsageConfig, type PlanUsageAccessValue, type YamlPlanUsageSource } from './config.js';

export interface PlanUsageServerConfig {
  access: Record<string, PlanUsageAccessValue>;
  sources: YamlPlanUsageSource[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readConfigText(path: string): Promise<string> {
  try {
    const content = await readFile(path, 'utf8');
    return content.trim().length > 0 ? content : '{}\n';
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return '{}\n';
    throw error;
  }
}

/** Apply `mutate` to the current `usage.access` / `usage.sources` and write them back. */
export async function updatePlanUsageServerConfig(mutate: (usage: PlanUsageServerConfig) => void): Promise<void> {
  await runSettingsWriteSerialized(async () => {
    const path = getGlobalConfigPath();
    const doc = parseDocument(await readConfigText(path));
    if (doc.contents === null) doc.contents = parseDocument('{}\n').contents;
    const usage: unknown = (doc.toJS() as Record<string, unknown> | null)?.['usage'];
    const current: PlanUsageServerConfig = {
      access: isRecord(usage) && isRecord(usage['access']) ? { ...(usage['access'] as Record<string, PlanUsageAccessValue>) } : {},
      sources: isRecord(usage) && Array.isArray(usage['sources']) ? [...(usage['sources'] as YamlPlanUsageSource[])] : [],
    };
    mutate(current);
    if (!isMap(doc.get('usage'))) doc.set('usage', doc.createNode({}));
    if (Object.keys(current.access).length > 0) doc.setIn(['usage', 'access'], current.access);
    else doc.deleteIn(['usage', 'access']);
    if (current.sources.length > 0) doc.setIn(['usage', 'sources'], current.sources);
    else doc.deleteIn(['usage', 'sources']);
    await writeFile(path, doc.toString({ lineWidth: 120 }), { encoding: 'utf8', mode: 0o600 });
    // writeFile's mode applies only to a file it creates.
    await chmod(path, 0o600);
    invalidatePlanUsageConfig();
  });
}
