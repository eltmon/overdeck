/**
 * Agent browser access settings door (PAN-6042 WI-3, §5.7), modelled on
 * src/lib/computer-use/settings.ts: a path-scoped writer for config.yaml's
 * `browser.agent_access` block. Only the edited paths change (`setIn` /
 * `deleteIn`), so comments and every other node keep their text. Serves
 * `GET` and `PUT /api/browser/agent-access`.
 *
 * The view is the effective global setting: a locked managed-policy value,
 * else config.yaml's `enabled`, else an unlocked policy value, else on.
 */
import { readFile } from 'node:fs/promises';
import type { BrowserAgentAccessPolicy, BrowserAgentAccessSettings } from '@overdeck/contracts';
import { isMap, parseDocument, type Document } from 'yaml';

import { DEFAULT_NORMALIZED_BROWSER, normalizeBrowserConfig, type YamlBrowserConfig } from '../config-yaml/browser.js';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import { writeFileAtomic } from '../model-presets/state.js';
import {
  isInvalidManagedPolicy,
  readManagedPolicy,
  type ManagedPolicyResult,
} from '../policy/managed-policy.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { decideAgentAccess } from './agent-access.js';

export interface AgentAccessSettingsDeps {
  configPath?: string;
  readPolicy?: () => Promise<ManagedPolicyResult>;
}

/** Bad request input (route → 400). */
export class AgentAccessSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentAccessSettingsValidationError';
  }
}

/** ~/.overdeck/config.yaml has a YAML syntax error (route → 422). */
export class AgentAccessConfigSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentAccessConfigSyntaxError';
  }
}

/** The managed policy locks `browser.agentAccess`, and the request set `enabled` (route → 409 `browser_policy_locked`). */
export class AgentAccessPolicyLockedError extends Error {
  constructor(readonly organization: string) {
    super(`Agent browser access is set by ${organization} and cannot be changed here.`);
    this.name = 'AgentAccessPolicyLockedError';
  }
}

const PRIVATE_NETWORK_VALUES = ['loopback', 'all', 'none'] as const;
const UPDATE_KEYS = new Set(['enabled', 'projects', 'privateNetwork']);

function resolveConfigPath(deps: AgentAccessSettingsDeps | undefined): string {
  return deps?.configPath ?? getGlobalConfigPath();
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
    throw new AgentAccessConfigSyntaxError(`~/.overdeck/config.yaml has a YAML syntax error: ${configLoadErrorSummary(doc.errors[0])}`);
  }
}

function policyView(policy: ManagedPolicyResult): BrowserAgentAccessPolicy | null {
  if (policy === null) return null;
  if (isInvalidManagedPolicy(policy)) {
    return { organization: '', supportUrl: null, lockedAgentAccess: null, invalid: `${policy.path}: ${policy.invalid}` };
  }
  const setting = policy.settings['browser.agentAccess'];
  return {
    organization: policy.organization,
    supportUrl: policy.supportUrl,
    lockedAgentAccess: setting?.locked ? setting.value : null,
    invalid: null,
  };
}

function viewFromDocument(doc: Document, policy: ManagedPolicyResult): BrowserAgentAccessSettings {
  assertNoSyntaxError(doc);
  const browser = (doc.toJS() as { browser?: YamlBrowserConfig } | null)?.browser;
  // Only the agent_access block: another browser key's error belongs to the config loader.
  const block = browser && typeof browser === 'object' ? { agent_access: browser.agent_access } : undefined;
  const config = normalizeBrowserConfig(block, DEFAULT_NORMALIZED_BROWSER).agentAccess;
  const valid = isInvalidManagedPolicy(policy) ? null : policy;
  return {
    enabled: decideAgentAccess(null, config, valid).allowed,
    projects: { ...config.projects },
    privateNetwork: config.privateNetwork,
    policy: policyView(policy),
  };
}

const readPolicyWith = (deps: AgentAccessSettingsDeps | undefined) => (deps?.readPolicy ?? (() => readManagedPolicy()))();

/** Reads `browser.agent_access` with the managed policy. A missing config.yaml reads as the defaults. */
export async function readAgentAccessSettings(deps?: AgentAccessSettingsDeps): Promise<BrowserAgentAccessSettings> {
  const [doc, policy] = await Promise.all([readConfigDocument(resolveConfigPath(deps)), readPolicyWith(deps)]);
  return viewFromDocument(doc, policy);
}

interface ValidUpdate {
  readonly enabled?: boolean;
  readonly projects?: Readonly<Record<string, boolean | null>>;
  readonly privateNetwork?: (typeof PRIVATE_NETWORK_VALUES)[number];
}

function validateUpdate(input: unknown): ValidUpdate {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new AgentAccessSettingsValidationError('body must be an object: { enabled?, projects?, privateNetwork? }');
  }
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!UPDATE_KEYS.has(key)) throw new AgentAccessSettingsValidationError(`unknown key ${key}`);
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    throw new AgentAccessSettingsValidationError('enabled must be a boolean');
  }
  if (body.projects !== undefined) {
    if (typeof body.projects !== 'object' || body.projects === null || Array.isArray(body.projects)) {
      throw new AgentAccessSettingsValidationError('projects must be an object of project key → true, false or null');
    }
    for (const [project, value] of Object.entries(body.projects)) {
      if (project.trim() === '') throw new AgentAccessSettingsValidationError('a project key must not be empty');
      if (value !== null && typeof value !== 'boolean') {
        throw new AgentAccessSettingsValidationError(`projects.${project} must be true, false or null`);
      }
    }
  }
  if (body.privateNetwork !== undefined && !(PRIVATE_NETWORK_VALUES as readonly unknown[]).includes(body.privateNetwork)) {
    throw new AgentAccessSettingsValidationError('privateNetwork must be one of loopback, all, none');
  }
  return body as ValidUpdate;
}

function ensureMap(doc: Document, path: readonly string[]): void {
  if (!isMap(doc.getIn(path))) doc.setIn(path, doc.createNode({}));
}

/**
 * Writes any subset of `{ enabled, projects, privateNetwork }`; a project set to
 * null loses its override. Runs inside `runSettingsWriteSerialized` and re-reads
 * the file so the edit lands on the latest text. Throws without writing on bad
 * input, a YAML syntax error, or `enabled` while the managed policy locks it.
 */
export async function saveAgentAccessSettings(
  input: unknown,
  deps?: AgentAccessSettingsDeps,
): Promise<BrowserAgentAccessSettings> {
  const update = validateUpdate(input);
  const policy = await readPolicyWith(deps);
  if (update.enabled !== undefined && policy !== null && !isInvalidManagedPolicy(policy)) {
    if (policy.settings['browser.agentAccess']?.locked) throw new AgentAccessPolicyLockedError(policy.organization);
  }

  const path = resolveConfigPath(deps);
  return runSettingsWriteSerialized(async () => {
    const doc = await readConfigDocument(path);
    assertNoSyntaxError(doc);
    ensureMap(doc, ['browser']);
    ensureMap(doc, ['browser', 'agent_access']);
    if (update.enabled !== undefined) doc.setIn(['browser', 'agent_access', 'enabled'], update.enabled);
    if (update.privateNetwork !== undefined) {
      doc.setIn(['browser', 'agent_access', 'private_network'], update.privateNetwork);
    }
    if (update.projects !== undefined) {
      ensureMap(doc, ['browser', 'agent_access', 'projects']);
      for (const [project, value] of Object.entries(update.projects)) {
        if (value === null) doc.deleteIn(['browser', 'agent_access', 'projects', project]);
        else doc.setIn(['browser', 'agent_access', 'projects', project], value);
      }
    }
    await writeFileAtomic(path, doc.toString({ lineWidth: 120 }), 0o600);
    clearConfigCache();
    return viewFromDocument(doc, policy);
  });
}
