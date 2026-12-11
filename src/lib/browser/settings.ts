/**
 * Browser settings door (PAN-6044, PRD §5.3): a path-scoped writer for
 * config.yaml's `browser.default_profile`, `browser.profile_scope` and
 * `browser.identity`, copied from src/lib/computer-use/settings.ts. Only those
 * paths are edited with `setIn`, so comments and every other node in the file
 * keep their text. The `browser:` block stays global-layer-only.
 *
 * PAN-6039 (D-11, §6.5) adds the General keys (search engine, links, home page,
 * default zoom, appearance and viewport, downloads folder) and `executable`. Each
 * is validated by the config normalizer itself, and an error names the field.
 *
 * PAN-6045 adds `keep_session_cookies` as one more General key. PAN-6046 adds
 * `offer_to_save_passwords` and `password_fill_reauth` the same way.
 *
 * PAN-6047 (WI-18, §5.11) adds `network`: a partial input writes only the
 * `browser.network.*` paths it sets, validated strictly (a bad value names its field).
 * PAN-6052 (P16) adds the Captures keys `capture_retention_days`, `recording_frame_rate` and
 * `recording_show_input`, validated the same way.
 *
 * PAN-6048 (P12) adds `extensions`, the browser-extensions switch. A locked managed policy is
 * refused by the route before it calls the writer (`decideExtensions(...).locked` → 409 `policy_denied`).
 */
import { readFile } from 'node:fs/promises';
import {
  BrowserViewportSetting,
  type BrowserAppearance,
  type BrowserIdentityMode,
  type BrowserOpenLinksIn,
  type BrowserProfileScope,
  type BrowserRecordingFrameRate,
  type BrowserSearchEngine,
} from '@overdeck/contracts';
import { Option, Schema } from 'effect';
import { isMap, parseDocument, type Document } from 'yaml';
import { clearConfigCache, getGlobalConfigPath } from '../config-yaml/load.js';
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import {
  BROWSER_IDENTITY_MODES,
  BROWSER_PROFILE_SCOPES,
  DEFAULT_NORMALIZED_BROWSER,
  formatBrowserViewportSetting,
  normalizeBrowserConfig,
  normalizeBrowserDesktop,
  type NormalizedBrowserConfig,
  type NormalizedBrowserDesktop,
  type YamlBrowserConfig,
} from '../config-yaml/browser.js';
import {
  DEFAULT_BROWSER_NETWORK,
  normalizeBrowserNetwork,
  validateBrowserNetworkInput,
  type BrowserNetworkWrite,
  type NormalizedBrowserNetwork,
} from '../config-yaml/browser-network.js';

export interface BrowserSettingsDeps {
  configPath?: string;
}

export interface BrowserProfileSettings {
  readonly defaultProfile: string;
  readonly profileScope: BrowserProfileScope;
  readonly identity: BrowserIdentityMode;
  // PAN-6039 General settings and the engine's executable.
  readonly searchEngine: BrowserSearchEngine;
  readonly customSearchUrl: string;
  readonly openLinksIn: BrowserOpenLinksIn;
  readonly homePage: string | null;
  readonly defaultZoom: number;
  readonly defaultAppearance: BrowserAppearance;
  readonly defaultViewport: BrowserViewportSetting;
  readonly downloadsDir: string;
  readonly executable: string | null;
  // PAN-6045 Session & cookies.
  readonly keepSessionCookies: boolean;
  // PAN-6046 Passwords.
  readonly offerToSavePasswords: boolean;
  readonly passwordFillReauth: boolean;
  // PAN-6047 Network.
  readonly network: NormalizedBrowserNetwork;
  // PAN-6052 Captures.
  readonly captureRetentionDays: number;
  readonly recordingFrameRate: BrowserRecordingFrameRate;
  readonly recordingShowInput: boolean;
  // PAN-6048 Extensions.
  readonly extensions: boolean;
  // PAN-6050 D-20: Settings → Browser → Desktop app.
  readonly desktop: NormalizedBrowserDesktop;
}

export type BrowserProfileSettingsInput = Omit<Partial<BrowserProfileSettings>, 'network'> & {
  readonly network?: unknown;
};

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
  searchEngine: 'search_engine',
  customSearchUrl: 'custom_search_url',
  openLinksIn: 'open_links_in',
  homePage: 'home_page',
  defaultZoom: 'default_zoom',
  defaultAppearance: 'default_appearance',
  defaultViewport: 'default_viewport',
  downloadsDir: 'downloads_dir',
  executable: 'executable',
  keepSessionCookies: 'keep_session_cookies',
  offerToSavePasswords: 'offer_to_save_passwords',
  passwordFillReauth: 'password_fill_reauth',
  network: 'network',
  captureRetentionDays: 'capture_retention_days',
  recordingFrameRate: 'recording_frame_rate',
  recordingShowInput: 'recording_show_input',
  extensions: 'extensions',
  desktop: 'desktop',
} as const satisfies Record<keyof BrowserProfileSettings, keyof YamlBrowserConfig>;

/** PAN-6039: keys the config normalizer validates; their view reads the normalized value. */
const GENERAL_KEYS = [
  'searchEngine',
  'customSearchUrl',
  'openLinksIn',
  'homePage',
  'defaultZoom',
  'defaultAppearance',
  'defaultViewport',
  'downloadsDir',
  'executable',
  'keepSessionCookies',
  'offerToSavePasswords',
  'passwordFillReauth',
  'captureRetentionDays',
  'recordingFrameRate',
  'recordingShowInput',
  'extensions',
] as const satisfies ReadonlyArray<keyof BrowserProfileSettings & keyof NormalizedBrowserConfig>;
type GeneralKey = (typeof GENERAL_KEYS)[number];

/** One key's normalized value, or its default when the stored value is invalid. */
function normalizedKey<K extends GeneralKey>(key: K, raw: Record<string, unknown>): NormalizedBrowserConfig[K] {
  const yamlKey = KEY_PATHS[key];
  if (raw[yamlKey] === undefined) return DEFAULT_NORMALIZED_BROWSER[key];
  try {
    return normalizeBrowserConfig({ [yamlKey]: raw[yamlKey] } as YamlBrowserConfig, DEFAULT_NORMALIZED_BROWSER)[key];
  } catch {
    return DEFAULT_NORMALIZED_BROWSER[key];
  }
}

const decodeViewport = Schema.decodeUnknownOption(BrowserViewportSetting);

/** The YAML value a General key's input writes (null deletes the key), or throws naming the field. */
function yamlValueOf(key: GeneralKey, value: unknown): unknown {
  let yamlValue: unknown = value;
  if (key === 'defaultViewport') {
    const setting = decodeViewport(value);
    if (Option.isNone(setting)) {
      throw new BrowserSettingsValidationError('defaultViewport must be { _tag: Fill }, a Preset or a Freeform viewport');
    }
    yamlValue = formatBrowserViewportSetting(setting.value);
  }
  if (yamlValue === null && (key === 'homePage' || key === 'executable')) return null;
  try {
    normalizeBrowserConfig({ [KEY_PATHS[key]]: yamlValue } as YamlBrowserConfig, DEFAULT_NORMALIZED_BROWSER);
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(/^config\.yaml: browser\.[a-z_]+ /, '') : String(error);
    throw new BrowserSettingsValidationError(`${key} ${reason}`);
  }
  return typeof yamlValue === 'string' ? yamlValue.trim() : yamlValue;
}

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
  return {
    defaultProfile,
    profileScope,
    identity,
    searchEngine: normalizedKey('searchEngine', raw),
    customSearchUrl: normalizedKey('customSearchUrl', raw),
    openLinksIn: normalizedKey('openLinksIn', raw),
    homePage: normalizedKey('homePage', raw),
    defaultZoom: normalizedKey('defaultZoom', raw),
    defaultAppearance: normalizedKey('defaultAppearance', raw),
    defaultViewport: normalizedKey('defaultViewport', raw),
    downloadsDir: normalizedKey('downloadsDir', raw),
    executable: normalizedKey('executable', raw),
    keepSessionCookies: normalizedKey('keepSessionCookies', raw),
    offerToSavePasswords: normalizedKey('offerToSavePasswords', raw),
    passwordFillReauth: normalizedKey('passwordFillReauth', raw),
    network: normalizeBrowserNetwork(raw.network, DEFAULT_BROWSER_NETWORK, () => undefined),
    captureRetentionDays: normalizedKey('captureRetentionDays', raw),
    recordingFrameRate: normalizedKey('recordingFrameRate', raw),
    recordingShowInput: normalizedKey('recordingShowInput', raw),
    extensions: normalizedKey('extensions', raw),
    desktop: normalizeBrowserDesktop(raw.desktop, DEFAULT_NORMALIZED_BROWSER.desktop, () => undefined),
  };
}

/** PAN-6050 D-20: `desktop` input → the `browser.desktop.*` keys it writes. */
function validateDesktopInput(value: unknown): ReadonlyArray<readonly ['native_render' | 'preview_tunnel', boolean]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BrowserSettingsValidationError('desktop must be an object with nativeRender and/or previewTunnel');
  }
  const writes: Array<readonly ['native_render' | 'preview_tunnel', boolean]> = [];
  for (const [key, yamlKey] of [['nativeRender', 'native_render'], ['previewTunnel', 'preview_tunnel']] as const) {
    const field = (value as Record<string, unknown>)[key];
    if (field === undefined) continue;
    if (typeof field !== 'boolean') throw new BrowserSettingsValidationError(`desktop.${key} must be true or false`);
    writes.push([yamlKey, field]);
  }
  const unknownKey = Object.keys(value).find((key) => key !== 'nativeRender' && key !== 'previewTunnel');
  if (unknownKey !== undefined) throw new BrowserSettingsValidationError(`unknown key desktop.${unknownKey}; expected nativeRender or previewTunnel`);
  if (writes.length === 0) throw new BrowserSettingsValidationError('desktop must set nativeRender or previewTunnel');
  return writes;
}

/** Reads the three profile settings. A missing config.yaml reads as the defaults. */
export async function readBrowserProfileSettings(deps?: BrowserSettingsDeps): Promise<BrowserProfileSettings> {
  return viewFromDocument(await readConfigDocument(resolveConfigPath(deps)));
}

/** Validated input: the profile keys' values and each General key's YAML value (null deletes it). */
interface ValidatedInput {
  readonly profile: { -readonly [K in 'defaultProfile' | 'profileScope' | 'identity']?: BrowserProfileSettings[K] };
  readonly general: Partial<Record<GeneralKey, unknown>>;
  /** `browser.network.*` writes. */
  readonly network: ReadonlyArray<BrowserNetworkWrite>;
  /** `browser.desktop.*` writes (PAN-6050). */
  readonly desktop: ReadonlyArray<readonly ['native_render' | 'preview_tunnel', boolean]>;
}

function validateInput(input: unknown): ValidatedInput {
  const expected = Object.keys(KEY_PATHS).join(', ');
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BrowserSettingsValidationError(`body must be an object with any of ${expected}`);
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    throw new BrowserSettingsValidationError(`body must set at least one of ${expected}`);
  }
  const unknownKey = keys.find((key) => !(key in KEY_PATHS));
  if (unknownKey !== undefined) {
    throw new BrowserSettingsValidationError(`unknown key ${unknownKey}; expected one of ${expected}`);
  }
  const body = input as Record<string, unknown>;
  const out: ValidatedInput['profile'] = {};
  const general: ValidatedInput['general'] = {};
  for (const key of GENERAL_KEYS) {
    if (body[key] !== undefined) general[key] = yamlValueOf(key, body[key]);
  }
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
  let network: BrowserNetworkWrite[] = [];
  if (body.network !== undefined) {
    try {
      network = validateBrowserNetworkInput(body.network);
    } catch (error) {
      throw new BrowserSettingsValidationError(error instanceof Error ? error.message : String(error));
    }
  }
  const desktop = body.desktop === undefined ? [] : validateDesktopInput(body.desktop);
  return { profile: out, general, network, desktop };
}

/**
 * Writes `browser.default_profile`, `browser.profile_scope`, `browser.identity` and,
 * since PAN-6039, the General keys and `browser.executable`, for the keys `input` sets
 * (a null home page or executable removes the key). Runs inside `runSettingsWriteSerialized` and re-reads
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
    for (const key of ['defaultProfile', 'profileScope', 'identity'] as const) {
      const value = values.profile[key];
      if (value !== undefined) doc.setIn(['browser', KEY_PATHS[key]], value);
    }
    for (const key of GENERAL_KEYS) {
      if (!(key in values.general)) continue;
      const value = values.general[key];
      if (value === null) doc.deleteIn(['browser', KEY_PATHS[key]]);
      else doc.setIn(['browser', KEY_PATHS[key]], value);
    }
    if (values.network.length > 0 && !isMap(doc.getIn(['browser', 'network']))) {
      doc.setIn(['browser', 'network'], doc.createNode({}));
    }
    for (const write of values.network) {
      if (write.path.length === 2 && !isMap(doc.getIn(['browser', 'network', write.path[0]]))) {
        doc.setIn(['browser', 'network', write.path[0]], doc.createNode({}));
      }
      doc.setIn(['browser', 'network', ...write.path], write.value);
    }
    if (values.desktop.length > 0 && !isMap(doc.getIn(['browser', 'desktop']))) doc.setIn(['browser', 'desktop'], doc.createNode({}));
    for (const [key, value] of values.desktop) doc.setIn(['browser', 'desktop', key], value);
    await writeFileAtomic(path, doc.toString({ lineWidth: 120 }), 0o600);
    clearConfigCache();
    return viewFromDocument(doc);
  });
}
