/**
 * Save the model of new conversations (PAN-8316): the one leaf `models.default_conversation_model` in
 * config.yaml, and `enabled` of its provider when that is off, or the model picker would not offer it.
 *
 * It runs as one turn of the settings write queue and re-reads the file there, so a Settings save and
 * this write both land. Every other key and comment stays, also a harness that the user set for the
 * provider. A file that does not parse is left as it is, and the call throws.
 *
 * `onlyIfUnset` (PAN-8322) writes nothing when the file holds a default model at that moment. The answer says
 * whether the model was written.
 */
import { isMap, isScalar, parseDocument, type Document } from 'yaml';

import { clearConfigCache, getGlobalConfigPath } from './config-yaml/load.js';
import { readConfigText, writeConfigTextAtomic } from './plan-usage/config-write.js';
import type { ProviderName } from './providers.js';
import { runSettingsWriteSerialized } from './settings-api.js';

/** `setIn` refuses a path through an empty `models:` or one that holds a plain value. */
function ensureMapAt(doc: Document, path: readonly string[]): void {
  if (!isMap(doc.getIn(path, true))) doc.setIn(path, doc.createNode({}));
}

function enableProvider(doc: Document, provider: ProviderName): void {
  const path = ['models', 'providers', provider];
  const entry = doc.getIn(path, true);
  if (isMap(entry)) {
    if (entry.get('enabled') !== true) entry.set('enabled', true);
    return;
  }
  // Only Anthropic is on without an entry.
  if (entry === undefined ? provider === 'anthropic' : isScalar(entry) && entry.value === true) return;
  ensureMapAt(doc, ['models', 'providers']);
  doc.setIn(path, true);
}

export async function writeDefaultConversationModel(
  model: string,
  provider: ProviderName,
  { onlyIfUnset = false }: { onlyIfUnset?: boolean } = {},
): Promise<boolean> {
  return runSettingsWriteSerialized(async () => {
    const path = getGlobalConfigPath();
    const doc = parseDocument(await readConfigText(path));
    const [broken] = doc.errors;
    if (broken) throw broken;
    if (!isMap(doc.contents)) doc.contents = parseDocument('{}\n').contents;
    if (onlyIfUnset && doc.hasIn(['models', 'default_conversation_model'])) return false;
    ensureMapAt(doc, ['models']);
    doc.setIn(['models', 'default_conversation_model'], model);
    enableProvider(doc, provider);
    await writeConfigTextAtomic(path, doc.toString({ lineWidth: 120 }));
    clearConfigCache();
    return true;
  });
}
