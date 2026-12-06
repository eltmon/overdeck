/**
 * Browser profile settings door (PAN-6044, PRD §5.3): a path-scoped writer for
 * config.yaml's `browser.default_profile`, `browser.profile_scope` and
 * `browser.identity`, copied from src/lib/computer-use/settings.ts. Only those
 * paths are edited with `setIn`, so comments and every other node in the file
 * keep their text. The `browser:` block stays global-layer-only.
 */
import { readFile } from 'node:fs/promises';
import type { BrowserIdentityMode, BrowserProfileScope } from '@overdeck/contracts';
import { isMap, parseDocument, type Document } from 'yaml';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import {
  BROWSER_IDENTITY_MODES,
  BROWSER_PROFILE_SCOPES,
  DEFAULT_NORMALIZED_BROWSER,
} from '../config-yaml/browser.js';

export interface BrowserSettingsDeps {
  configPath?: string;
}

export interface BrowserProfileSettings {
  readonly defaultProfile: string;
  readonly profileScope: BrowserProfileScope;
  readonly identity: BrowserIdentityMode;
}

export type BrowserProfileSettingsInput = Partial<BrowserProfileSettings>;

/** Bad request input (route → 400). */
export class BrowserSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserSettingsValidationError';
  }
}

/** ~/.overdeck/config.yaml has a YAML syntax error (route → 422). */
export class BrowserConfigSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserConfigSyntaxError';
  }
}

const KEY_PATHS = {
  defaultProfile: 'default_profile',
  profileScope: 'profile_scope',
  identity: 'identity',
} as const satisfies Record<keyof BrowserProfileSettings, string>;

function resolveConfigPath(deps: BrowserSettingsDeps | undefined): string {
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
    throw new BrowserConfigSyntaxError(`~/.overdeck/config.yaml has a YAML syntax error: ${configLoadErrorSummary(doc.errors[0])}`);
  }
}

/** Reads the three keys leniently: a missing or invalid value reads as its default. */
function viewFromDocument(doc: Document): BrowserProfileSettings {
  assertNoSyntaxError(doc);
  const block = (doc.toJS() as { browser?: Record<string, unknown> | null } | null)?.browser;
  const raw = typeof block === 'object' && block !== null ? block : {};
  const defaultProfile =
    typeof raw.default_profile === 'string' && raw.default_profile.trim() !== ''
      ? raw.default_profile.trim()
      : DEFAULT_NORMALIZED_BROWSER.defaultProfile;
  const profileScope = (BROWSER_PROFILE_SCOPES as readonly unknown[]).includes(raw.profile_scope)
    ? (raw.profile_scope as BrowserProfileScope)
    : DEFAULT_NORMALIZED_BROWSER.profileScope;
  const identity = (BROWSER_IDENTITY_MODES as readonly unknown[]).includes(raw.identity)
    ? (raw.identity as BrowserIdentityMode)
    : DEFAULT_NORMALIZED_BROWSER.identity;
  return { defaultProfile, profileScope, identity };
}

/** Reads the three profile settings. A missing config.yaml reads as the defaults. */
export async function readBrowserProfileSettings(deps?: BrowserSettingsDeps): Promise<BrowserProfileSettings> {
  return viewFromDocument(await readConfigDocument(resolveConfigPath(deps)));
}

function validateInput(input: unknown): BrowserProfileSettingsInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BrowserSettingsValidationError('body must be an object: { defaultProfile?, profileScope?, identity? }');
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    throw new BrowserSettingsValidationError('body must set at least one of defaultProfile, profileScope, identity');
  }
  const unknownKey = keys.find((key) => !(key in KEY_PATHS));
  if (unknownKey !== undefined) {
    throw new BrowserSettingsValidationError(`unknown key ${unknownKey}; expected defaultProfile, profileScope or identity`);
  }
  const body = input as Record<string, unknown>;
  const out: { -readonly [K in keyof BrowserProfileSettings]?: BrowserProfileSettings[K] } = {};
  if (body.defaultProfile !== undefined) {
    if (typeof body.defaultProfile !== 'string' || body.defaultProfile.trim() === '') {
      throw new BrowserSettingsValidationError('defaultProfile must be a non-empty profile id');
    }
    out.defaultProfile = body.defaultProfile.trim();
  }
  if (body.profileScope !== undefined) {
    if (!(BROWSER_PROFILE_SCOPES as readonly unknown[]).includes(body.profileScope)) {
      throw new BrowserSettingsValidationError(`profileScope must be one of ${BROWSER_PROFILE_SCOPES.join(', ')}`);
    }
    out.profileScope = body.profileScope as BrowserProfileScope;
  }
  if (body.identity !== undefined) {
    if (!(BROWSER_IDENTITY_MODES as readonly unknown[]).includes(body.identity)) {
      throw new BrowserSettingsValidationError(`identity must be one of ${BROWSER_IDENTITY_MODES.join(', ')}`);
    }
    out.identity = body.identity as BrowserIdentityMode;
  }
  return out;
}

/**
 * Writes `browser.default_profile`, `browser.profile_scope` and `browser.identity`
 * for the keys `input` sets. Runs inside `runSettingsWriteSerialized` and re-reads
 * the file so the edit lands on the latest text. Throws without writing on bad
 * input or a YAML syntax error.
 */
export function saveBrowserProfileSettings(input: unknown, deps?: BrowserSettingsDeps): Promise<BrowserProfileSettings> {
  const values = validateInput(input);
  const path = resolveConfigPath(deps);
  return runSettingsWriteSerialized(async () => {
    const doc = await readConfigDocument(path);
    assertNoSyntaxError(doc);
    if (!isMap(doc.getIn(['browser']))) doc.setIn(['browser'], doc.createNode({}));
    for (const key of Object.keys(KEY_PATHS) as Array<keyof BrowserProfileSettings>) {
      const value = values[key];
      if (value !== undefined) doc.setIn(['browser', KEY_PATHS[key]], value);
    }
    await writeFileAtomic(path, doc.toString({ lineWidth: 120 }), 0o600);
    clearConfigCache();
    return viewFromDocument(doc);
  });
}
