/**
 * The shared half of the chat settings doors (PAN-6603, PAN-7720): one serialized edit of a provider's
 * block under `integrations` in ~/.overdeck/config.yaml, modelled on src/lib/computer-use/settings.ts.
 * Only the named leaf is edited, so comments and every other key stay. The text is checked the way the
 * config loader reads it, before and after the edit: a file that does not load silently falls back to
 * defaults, which would turn the provider off.
 *
 * The writers are slack-settings.ts and google-chat-settings.ts.
 */
import { readFile } from 'node:fs/promises';
import yaml from 'js-yaml';
import { isMap, isScalar, parseDocument, Scalar, type Document } from 'yaml';

import { DEFAULT_NORMALIZED_INTEGRATIONS, normalizeIntegrationsConfig, type NormalizedIntegrationsConfig, type YamlIntegrationsConfig } from '../config-yaml/integrations.js';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { runSettingsWriteSerialized } from '../settings-api.js';

/** config.yaml has a YAML error or an `integrations` block that the loader refuses (route → 422). */
export class IntegrationsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationsConfigError';
  }
}

async function readConfigText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function syntaxError(error: unknown): IntegrationsConfigError {
  return new IntegrationsConfigError(`~/.overdeck/config.yaml has a YAML syntax error: ${configLoadErrorSummary(error)}`); // PAN-5720
}

/** The integration settings that the config loader reads from `text`; it uses the loader's own YAML parser. */
function integrationsOf(text: string): NormalizedIntegrationsConfig {
  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (error) {
    throw syntaxError(error);
  }
  const block = (parsed as { integrations?: YamlIntegrationsConfig } | null | undefined)?.integrations;
  try {
    return normalizeIntegrationsConfig(block, DEFAULT_NORMALIZED_INTEGRATIONS);
  } catch (error) {
    throw new IntegrationsConfigError((error as Error).message);
  }
}

function editableDocument(text: string): Document {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw syntaxError(doc.errors[0]);
  if (doc.contents !== null && !isMap(doc.contents) && !(isScalar(doc.contents) && doc.contents.value === null)) {
    throw new IntegrationsConfigError('~/.overdeck/config.yaml must be a mapping');
  }
  return doc;
}

/** Makes `path` a map. An absent or null value becomes one, and a null keeps its comment. */
export function ensureMap(doc: Document, path: readonly string[]): void {
  const node = doc.getIn(path, true);
  if (isMap(node)) return;
  if (node !== undefined && node !== null && !(isScalar(node) && node.value === null)) {
    throw new IntegrationsConfigError(`config.yaml: ${path.join('.')} must be a mapping written in place`);
  }
  const map = doc.createNode({});
  if (isScalar(node)) map.commentBefore = [node.commentBefore, node.comment].filter(Boolean).join('\n') || null;
  doc.setIn(path, map);
}

/** Text in double quotes: the loader's parser reads a bare 2026-01-01, 1_000 or 1e5 as a date or a number. */
export function quoted(text: string): Scalar<string> {
  const scalar = new Scalar(text);
  scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

/**
 * One serialized turn: read, check, edit only when `isDone` says it is needed, check again, write.
 * `block` is the provider's key in the file, and `read` takes its settings from what the loader reads.
 */
export function editIntegrationSettings<T>(
  { block, read, configPath }: { readonly block: string; readonly read: (config: NormalizedIntegrationsConfig) => T; readonly configPath: string | undefined },
  isDone: (current: T) => boolean,
  edit: (doc: Document) => void,
): Promise<T> {
  const path = configPath ?? getGlobalConfigPath();
  return runSettingsWriteSerialized(async () => {
    const text = await readConfigText(path);
    const doc = editableDocument(text);
    const current = read(integrationsOf(text));
    if (isDone(current)) return current;
    ensureMap(doc, ['integrations']);
    ensureMap(doc, ['integrations', block]);
    edit(doc);
    const next = doc.toString({ lineWidth: 0 });
    const saved = read(integrationsOf(next));
    await writeFileAtomic(path, next, 0o600);
    clearConfigCache();
    return saved;
  });
}
