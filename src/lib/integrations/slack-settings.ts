/**
 * The Slack settings door (PAN-6603): the only writer of `integrations.slack.delegation` and
 * `integrations.slack.channel_projects` in ~/.overdeck/config.yaml, modelled on
 * src/lib/computer-use/settings.ts. Only the named leaf is edited, so comments and every other key
 * stay. The text is checked the way the config loader reads it, before and after the edit: a file
 * that does not load silently falls back to defaults, which would turn Slack off (NFR-3).
 */
import { readFile } from 'node:fs/promises';
import yaml from 'js-yaml';
import { isMap, isScalar, parseDocument, Scalar, type Document } from 'yaml';

import { DEFAULT_NORMALIZED_INTEGRATIONS, normalizeIntegrationsConfig, type NormalizedIntegrationsConfig, type YamlIntegrationsConfig } from '../config-yaml/integrations.js';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { runSettingsWriteSerialized } from '../settings-api.js';

type SlackSettings = NormalizedIntegrationsConfig['slack'];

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

/** The Slack settings that the config loader reads from `text`; it uses the loader's own YAML parser. */
function slackSettingsOf(text: string): SlackSettings {
  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (error) {
    throw syntaxError(error);
  }
  const block = (parsed as { integrations?: YamlIntegrationsConfig } | null | undefined)?.integrations;
  try {
    return normalizeIntegrationsConfig(block, DEFAULT_NORMALIZED_INTEGRATIONS).slack;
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
function ensureMap(doc: Document, path: readonly string[]): void {
  const node = doc.getIn(path, true);
  if (isMap(node)) return;
  if (node !== undefined && node !== null && !(isScalar(node) && node.value === null)) {
    throw new IntegrationsConfigError(`config.yaml: ${path.join('.')} must be a mapping written in place`);
  }
  const map = doc.createNode({});
  if (isScalar(node)) map.commentBefore = [node.commentBefore, node.comment].filter(Boolean).join('\n') || null;
  doc.setIn(path, map);
}

/** One serialized turn: read, check, edit only when `isDone` says it is needed, check again, write. */
function editSlackSettings(
  configPath: string | undefined,
  isDone: (current: SlackSettings) => boolean,
  edit: (doc: Document) => void,
): Promise<SlackSettings> {
  const path = configPath ?? getGlobalConfigPath();
  return runSettingsWriteSerialized(async () => {
    const text = await readConfigText(path);
    const doc = editableDocument(text);
    const current = slackSettingsOf(text);
    if (isDone(current)) return current;
    ensureMap(doc, ['integrations']);
    ensureMap(doc, ['integrations', 'slack']);
    edit(doc);
    const next = doc.toString({ lineWidth: 0 });
    const saved = slackSettingsOf(next);
    await writeFileAtomic(path, next, 0o600);
    clearConfigCache();
    return saved;
  });
}

/** Turns on Slack requests on this machine; a value that is already true causes no write. */
export async function turnOnSlackDelegation(deps?: { configPath?: string }): Promise<void> {
  await editSlackSettings(
    deps?.configPath,
    (current) => current.delegation,
    (doc) => doc.setIn(['integrations', 'slack', 'delegation'], true),
  );
}

/** Sets a channel's default project, or clears it with null. Answers the whole map after the write. */
export async function saveSlackChannelProject(
  channelId: string,
  projectKey: string | null,
  deps?: { configPath?: string },
): Promise<Readonly<Record<string, string>>> {
  const map = ['integrations', 'slack', 'channel_projects'];
  const saved = await editSlackSettings(
    deps?.configPath,
    (current) => (Object.hasOwn(current.channelProjects, channelId) ? current.channelProjects[channelId] : null) === projectKey,
    (doc) => {
      if (projectKey === null) {
        doc.deleteIn([...map, channelId]);
        return;
      }
      ensureMap(doc, map);
      // Quoted: the loader's parser reads a bare key such as 2026-01-01 or 1_000 as a date or a number.
      const value = new Scalar(projectKey);
      value.type = Scalar.QUOTE_DOUBLE;
      doc.setIn([...map, channelId], value);
    },
  );
  return saved.channelProjects;
}
