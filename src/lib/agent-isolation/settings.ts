/**
 * Agent isolation settings door (PAN-6196, PRD §6.3): a path-scoped reader/writer for
 * `agents.isolation` in config.yaml, mirroring src/lib/computer-use/settings.ts. Only that
 * block is edited with `setIn`, so comments and every other node in the file keep their text.
 * The block stays global-layer-only (stripProjectSecurity drops it from .pan.yaml).
 */
import { readFile } from 'node:fs/promises';
import { isMap, parseDocument, type Document } from 'yaml';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import type { YamlConfig } from '../config-yaml/schema.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { getOverdeckHome } from '../paths.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { allowWriteEntryProblem, readAgentIsolationConfig } from './config.js';

export type AgentIsolationValueSource = 'config' | 'default';

export interface AgentIsolationSettingsView {
  /** Values in effect for the next launch (what readAgentIsolationConfig returns for enabled / allow_docker). */
  enabled: boolean;
  allow_docker: boolean;
  /** Entries exactly as written in config.yaml (`~/` kept); [] when the key is absent. */
  allow_write: string[];
  sources: {
    enabled: AgentIsolationValueSource;
    allow_docker: AgentIsolationValueSource;
    allow_write: AgentIsolationValueSource;
  };
  /** Entries the launcher drops, with the reason (allowWriteEntryProblem). Normally empty. */
  ignored_allow_write: Array<{ entry: string; reason: string }>;
  /** Absolute path of the file read and written. */
  config_path: string;
}

export interface AgentIsolationSettingsPatch {
  enabled?: boolean;
  allow_docker?: boolean;
  allow_write?: string[];
}

export interface AgentIsolationSettingsDeps {
  configPath?: string;
  overdeckHome?: string;
}

/** Bad request input (route → 400). */
export class AgentIsolationSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentIsolationSettingsValidationError';
  }
}

/** config.yaml has a YAML syntax error, or the agents/agents.isolation block is malformed (route → 422). */
export class AgentIsolationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentIsolationConfigError';
  }
}

function resolveConfigPath(deps: AgentIsolationSettingsDeps | undefined): string {
  return deps?.configPath ?? getGlobalConfigPath();
}

function resolveOverdeckHome(deps: AgentIsolationSettingsDeps | undefined): string {
  return deps?.overdeckHome ?? getOverdeckHome();
}

async function readConfigDocument(path: string): Promise<Document> {
  try {
    return parseDocument(await readFile(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return parseDocument('');
    throw err;
  }
}

function assertNoSyntaxError(doc: Document): void {
  if (doc.errors.length > 0) {
    throw new AgentIsolationConfigError(`config.yaml has a YAML syntax error: ${configLoadErrorSummary(doc.errors[0])}`);
  }
}

/**
 * The structural checks only (syntax, and `agents` / `agents.isolation` each being a mapping or
 * absent) — never the per-field semantic checks `readAgentIsolationConfig` does (e.g. `allow_write`
 * being a list of strings). Run before editing, so a save that fixes a bad field (e.g.
 * `{ allow_write: [...] }` replacing a non-list value) is not blocked by the very value it replaces;
 * `viewFromDocument`'s post-edit call still catches a field a patch did not fix.
 */
function assertDocumentShape(doc: Document): { agentsRaw: unknown; isolationRaw: unknown } {
  assertNoSyntaxError(doc);
  const parsed = doc.toJS() as { agents?: unknown } | null;
  const agentsRaw = parsed?.agents;
  if (agentsRaw !== undefined && agentsRaw !== null && (typeof agentsRaw !== 'object' || Array.isArray(agentsRaw))) {
    throw new AgentIsolationConfigError('config.yaml: agents must be a mapping');
  }
  const isolationRaw = (agentsRaw as { isolation?: unknown } | undefined)?.isolation;
  if (isolationRaw !== undefined && isolationRaw !== null && (typeof isolationRaw !== 'object' || Array.isArray(isolationRaw))) {
    throw new AgentIsolationConfigError('config.yaml: agents.isolation must be a mapping');
  }
  return { agentsRaw, isolationRaw };
}

function viewFromDocument(doc: Document, overdeckHome: string, configPath: string): AgentIsolationSettingsView {
  const { isolationRaw } = assertDocumentShape(doc);

  let resolved: ReturnType<typeof readAgentIsolationConfig>;
  try {
    resolved = readAgentIsolationConfig({ agents: { isolation: isolationRaw } } as YamlConfig, () => {});
  } catch (err) {
    throw new AgentIsolationConfigError((err as Error).message);
  }

  const rawAllowWriteUnknown = (isolationRaw as { allow_write?: unknown } | undefined)?.allow_write;
  const rawAllowWrite = Array.isArray(rawAllowWriteUnknown) ? rawAllowWriteUnknown.filter((entry): entry is string => typeof entry === 'string') : [];
  const ignoredAllowWrite = rawAllowWrite
    .map((entry) => ({ entry, reason: allowWriteEntryProblem(entry, overdeckHome) }))
    .filter((item): item is { entry: string; reason: string } => item.reason !== null);

  return {
    enabled: resolved.enabled,
    allow_docker: resolved.allowDocker,
    allow_write: rawAllowWrite,
    sources: {
      enabled: doc.hasIn(['agents', 'isolation', 'enabled']) ? 'config' : 'default',
      allow_docker: doc.hasIn(['agents', 'isolation', 'allow_docker']) ? 'config' : 'default',
      allow_write: doc.hasIn(['agents', 'isolation', 'allow_write']) ? 'config' : 'default',
    },
    ignored_allow_write: ignoredAllowWrite,
    config_path: configPath,
  };
}

/** Reads `agents.isolation`. A missing config.yaml reads as all defaults. */
export async function readAgentIsolationSettings(deps?: AgentIsolationSettingsDeps): Promise<AgentIsolationSettingsView> {
  const path = resolveConfigPath(deps);
  return viewFromDocument(await readConfigDocument(path), resolveOverdeckHome(deps), path);
}

function validatePatch(input: unknown, overdeckHome: string): AgentIsolationSettingsPatch {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new AgentIsolationSettingsValidationError('body must be an object with at least one of: enabled, allow_docker, allow_write');
  }
  const allowedKeys = new Set(['enabled', 'allow_docker', 'allow_write']);
  const keys = Object.keys(input);
  if (keys.length === 0 || keys.some((key) => !allowedKeys.has(key))) {
    throw new AgentIsolationSettingsValidationError('body must have at least one key, and only enabled, allow_docker, allow_write');
  }
  const raw = input as { enabled?: unknown; allow_docker?: unknown; allow_write?: unknown };
  const patch: AgentIsolationSettingsPatch = {};

  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') throw new AgentIsolationSettingsValidationError('enabled must be true or false');
    patch.enabled = raw.enabled;
  }
  if ('allow_docker' in raw) {
    if (typeof raw.allow_docker !== 'boolean') throw new AgentIsolationSettingsValidationError('allow_docker must be true or false');
    patch.allow_docker = raw.allow_docker;
  }
  if ('allow_write' in raw) {
    if (!Array.isArray(raw.allow_write) || raw.allow_write.some((entry) => typeof entry !== 'string')) {
      throw new AgentIsolationSettingsValidationError('allow_write must be a list of paths');
    }
    const entries = (raw.allow_write as string[]).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    for (const entry of entries) {
      const problem = allowWriteEntryProblem(entry, overdeckHome);
      if (problem) throw new AgentIsolationSettingsValidationError(problem.replace(/^\[overdeck\] /, ''));
    }
    patch.allow_write = entries;
  }
  return patch;
}

/**
 * Writes any subset of `enabled` / `allow_docker` / `allow_write`. Runs inside
 * `runSettingsWriteSerialized`, re-reads the file so the edit lands on the latest text, and
 * validates both the pre-edit and the post-edit document — a syntax error or a malformed
 * `agents`/`agents.isolation` block throws `AgentIsolationConfigError` (422) without writing.
 * Bad input throws `AgentIsolationSettingsValidationError` (400) before the file is even opened.
 */
export function saveAgentIsolationSettings(input: unknown, deps?: AgentIsolationSettingsDeps): Promise<AgentIsolationSettingsView> {
  const overdeckHome = resolveOverdeckHome(deps);
  const patch = validatePatch(input, overdeckHome);
  const path = resolveConfigPath(deps);

  return runSettingsWriteSerialized(async () => {
    const doc = await readConfigDocument(path);
    assertDocumentShape(doc); // structural checks only — see assertDocumentShape's doc comment

    if (!isMap(doc.getIn(['agents']))) doc.setIn(['agents'], doc.createNode({}));
    if (!isMap(doc.getIn(['agents', 'isolation']))) doc.setIn(['agents', 'isolation'], doc.createNode({}));
    if (patch.enabled !== undefined) doc.setIn(['agents', 'isolation', 'enabled'], patch.enabled);
    if (patch.allow_docker !== undefined) doc.setIn(['agents', 'isolation', 'allow_docker'], patch.allow_docker);
    if (patch.allow_write !== undefined) doc.setIn(['agents', 'isolation', 'allow_write'], patch.allow_write);

    const view = viewFromDocument(doc, overdeckHome, path);
    await writeFileAtomic(path, doc.toString({ lineWidth: 120 }), 0o600);
    clearConfigCache();
    return view;
  });
}
