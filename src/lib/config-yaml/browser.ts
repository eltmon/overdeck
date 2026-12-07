import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  BROWSER_CAPTURE_RETENTION_DAYS,
  BROWSER_RECORDING_FRAME_RATES,
  BROWSER_URL_MAX_LENGTH,
  BROWSER_VIEWPORT_MAX_AREA,
  BROWSER_VIEWPORT_MAX_DIMENSION,
  BROWSER_VIEWPORT_MIN_DIMENSION,
  BROWSER_VIEWPORT_PRESET_IDS,
  BROWSER_ZOOM_PERCENTS,
  isValidSearchUrlTemplate,
  type BrowserAppearance,
  type BrowserIdentityMode,
  type BrowserRecordingFrameRate,
  type BrowserOpenLinksIn,
  type BrowserProfileScope,
  type BrowserSearchEngine,
  type BrowserViewportPresetId,
  type BrowserViewportSetting,
} from '@overdeck/contracts';

import {
  DEFAULT_BROWSER_NETWORK,
  normalizeBrowserNetwork,
  type NormalizedBrowserNetwork,
  type YamlBrowserNetworkConfig,
} from './browser-network.js';

/**
 * Raw `browser:` block in ~/.overdeck/config.yaml (PAN-6037). Global layer only:
 * `stripProjectSecurity` drops it from project files, so a committed file can never
 * choose the executable the server spawns.
 */
export interface YamlBrowserConfig {
  engine?: 'auto' | 'bundled' | 'external';
  executable?: string;
  sandbox?: boolean;
  max_tabs?: number;
  memory_saver?: {
    enabled?: boolean;
    idle_hours?: number;
  };
  /** Profile new tabs use when no binding or scope rule chooses another (PAN-6044). */
  default_profile?: string;
  profile_scope?: 'shared' | 'project' | 'workspace';
  identity?: 'standard' | 'chrome';
  // PAN-6039 (P3) General settings.
  search_engine?: BrowserSearchEngine;
  /** A search URL with `%s` where the query goes; used when search_engine is custom. */
  custom_search_url?: string;
  open_links_in?: BrowserOpenLinksIn;
  /** An http(s) URL new tabs open; unset or null opens the new-tab page. */
  home_page?: string | null;
  default_zoom?: number;
  default_appearance?: BrowserAppearance;
  /** `fill`, `preset:<id>` or `preset:<id>:landscape`, or `freeform:<width>x<height>`. */
  default_viewport?: string;
  downloads_dir?: string;
  /** Agent browser control (PAN-6042 D-11). */
  agent_access?: {
    enabled?: boolean;
    /** Per-project overrides, keyed by project key. */
    projects?: Record<string, boolean>;
    private_network?: BrowserAgentPrivateNetworkSetting;
  };
  /** Cookie import from installed browsers and JSON files (PAN-6045 D-10). */
  cookie_import?: boolean;
  /** Manifest V3 extensions in eligible profiles (PAN-6048 D-6). */
  extensions?: boolean;
  /** Snapshot session cookies so they survive engine restarts (PAN-6045 D-7). */
  keep_session_cookies?: boolean;
  /** Offer to save a login a person typed (PAN-6046 D-18). */
  offer_to_save_passwords?: boolean;
  /** Ask for the system password before every saved-password fill (PAN-6046 D-9, D-18). */
  password_fill_reauth?: boolean;
  /** Dev-server discovery, localhost labels, linked routing, the bridge and the upstream proxy (PAN-6047). */
  network?: YamlBrowserNetworkConfig;
  /** Days user and agent captures are kept (PAN-6052 D-3). */
  capture_retention_days?: number;
  /** Encoder frame rate of user recordings, 30 or 60 (PAN-6052 D-5). */
  recording_frame_rate?: number;
  /** Draw click rings and key labels in user recordings (PAN-6052 D-7). */
  recording_show_input?: boolean;
  /** The desktop app's native tabs and preview tunnel (PAN-6050 D-20). */
  desktop?: {
    native_render?: boolean;
    preview_tunnel?: boolean;
  };
}

/** Which private addresses agents may load (PAN-6042 D-8). */
export type BrowserAgentPrivateNetworkSetting = 'loopback' | 'all' | 'none';

export interface NormalizedBrowserAgentAccess {
  enabled: boolean;
  /** Whether config.yaml sets `enabled`; an unlocked managed-policy value applies only when it does not (D-12). */
  enabledSet: boolean;
  projects: Record<string, boolean>;
  privateNetwork: BrowserAgentPrivateNetworkSetting;
}

export type BrowserEngineSetting = 'auto' | 'bundled' | 'external';

/** `browser.desktop` (PAN-6050 D-20). */
export interface NormalizedBrowserDesktop {
  /** Render new tabs in the desktop app's own webview when it can (D-2). */
  nativeRender: boolean;
  /** Serve remote-mode desktops through `/ws/browser-desktop-tunnel` (D-13). */
  previewTunnel: boolean;
  /** Whether config.yaml sets `preview_tunnel`; an unlocked managed-policy value applies only when it does not. */
  previewTunnelSet: boolean;
}

export interface NormalizedBrowserConfig {
  engine: BrowserEngineSetting;
  /** Absolute path of an external Chromium; `null` when unset. */
  executable: string | null;
  sandbox: boolean;
  maxTabs: number;
  memorySaver: { enabled: boolean; idleHours: number };
  /** A profile id; one that no longer exists falls back to `default` at resolution time. */
  defaultProfile: string;
  profileScope: BrowserProfileScope;
  identity: BrowserIdentityMode;
  // PAN-6039 (P3) General settings.
  searchEngine: BrowserSearchEngine;
  customSearchUrl: string;
  openLinksIn: BrowserOpenLinksIn;
  homePage: string | null;
  defaultZoom: number;
  defaultAppearance: BrowserAppearance;
  defaultViewport: BrowserViewportSetting;
  /** Absolute path downloads are saved to. */
  downloadsDir: string;
  agentAccess: NormalizedBrowserAgentAccess;
  cookieImport: boolean;
  /** Whether config.yaml sets `cookie_import`; an unlocked managed-policy value applies only when it does not (D-10). */
  cookieImportSet: boolean;
  extensions: boolean;
  /** Whether config.yaml sets `extensions`; an unlocked managed-policy value applies only when it does not (PAN-6048 D-6). */
  extensionsSet: boolean;
  keepSessionCookies: boolean;
  // PAN-6046 (P10) Passwords.
  offerToSavePasswords: boolean;
  passwordFillReauth: boolean;
  network: NormalizedBrowserNetwork;
  // PAN-6052 (P16) Captures.
  captureRetentionDays: number;
  recordingFrameRate: BrowserRecordingFrameRate;
  recordingShowInput: boolean;
  // PAN-6050 (P14) Desktop app.
  desktop: NormalizedBrowserDesktop;
}

export const BROWSER_ENGINE_SETTINGS: readonly BrowserEngineSetting[] = ['auto', 'bundled', 'external'];
export const BROWSER_PROFILE_SCOPES: readonly BrowserProfileScope[] = ['shared', 'project', 'workspace'];
export const BROWSER_IDENTITY_MODES: readonly BrowserIdentityMode[] = ['standard', 'chrome'];
export const BROWSER_AGENT_PRIVATE_NETWORK_SETTINGS: readonly BrowserAgentPrivateNetworkSetting[] = ['loopback', 'all', 'none'];
export const BROWSER_MAX_TABS_MIN = 1;
export const BROWSER_MAX_TABS_MAX = 64;
/** Whole awake hours, the range of Orca's Memory Saver setting. */
export const BROWSER_IDLE_HOURS_MIN = 1;
export const BROWSER_IDLE_HOURS_MAX = 168;
export const BROWSER_SEARCH_ENGINES: readonly BrowserSearchEngine[] = [
  'duckduckgo',
  'google',
  'bing',
  'brave',
  'kagi',
  'ecosia',
  'custom',
];
export const BROWSER_OPEN_LINKS_IN: readonly BrowserOpenLinksIn[] = ['overdeck', 'system'];
export const BROWSER_APPEARANCES: readonly BrowserAppearance[] = ['system', 'light', 'dark'];

/** Parses a `default_viewport` value; null when it is not one. */
export function parseBrowserViewportSetting(text: string): BrowserViewportSetting | null {
  const value = text.trim().toLowerCase();
  if (value === 'fill') return { _tag: 'Fill' };
  const preset = /^preset:([a-z0-9-]+)(?::(portrait|landscape))?$/.exec(value);
  if (preset) {
    const presetId = preset[1] as BrowserViewportPresetId;
    if (!(BROWSER_VIEWPORT_PRESET_IDS as readonly string[]).includes(presetId)) return null;
    return { _tag: 'Preset', presetId, orientation: preset[2] === 'landscape' ? 'landscape' : 'portrait' };
  }
  const freeform = /^freeform:(\d+)x(\d+)$/.exec(value);
  if (freeform) {
    const width = Number(freeform[1]);
    const height = Number(freeform[2]);
    const inRange = (side: number) => side >= BROWSER_VIEWPORT_MIN_DIMENSION && side <= BROWSER_VIEWPORT_MAX_DIMENSION;
    if (!inRange(width) || !inRange(height) || width * height > BROWSER_VIEWPORT_MAX_AREA) return null;
    return { _tag: 'Freeform', width, height };
  }
  return null;
}

/** The `default_viewport` text of a setting. */
export function formatBrowserViewportSetting(setting: BrowserViewportSetting): string {
  switch (setting._tag) {
    case 'Fill':
      return 'fill';
    case 'Preset':
      return setting.orientation === 'landscape' ? `preset:${setting.presetId}:landscape` : `preset:${setting.presetId}`;
    case 'Freeform':
      return `freeform:${setting.width}x${setting.height}`;
  }
}

/** An absolute http(s) URL of at most 2048 characters. */
export function isBrowserHomePage(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > BROWSER_URL_MAX_LENGTH) return false;
  const url = URL.parse(value);
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:');
}

export const DEFAULT_NORMALIZED_BROWSER: NormalizedBrowserConfig = {
  engine: 'auto',
  executable: null,
  sandbox: true,
  maxTabs: 32,
  memorySaver: { enabled: true, idleHours: 4 },
  defaultProfile: 'default',
  profileScope: 'shared',
  identity: 'standard',
  searchEngine: 'duckduckgo',
  customSearchUrl: '',
  openLinksIn: 'overdeck',
  homePage: null,
  defaultZoom: 100,
  defaultAppearance: 'system',
  defaultViewport: { _tag: 'Fill' },
  downloadsDir: join(homedir(), 'Downloads'),
  agentAccess: { enabled: true, enabledSet: false, projects: {}, privateNetwork: 'loopback' },
  cookieImport: true,
  cookieImportSet: false,
  extensions: true,
  extensionsSet: false,
  keepSessionCookies: true,
  offerToSavePasswords: true,
  passwordFillReauth: false,
  network: DEFAULT_BROWSER_NETWORK,
  captureRetentionDays: BROWSER_CAPTURE_RETENTION_DAYS.default,
  recordingFrameRate: 30,
  recordingShowInput: true,
  desktop: { nativeRender: true, previewTunnel: true, previewTunnelSet: false },
};

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEngineSetting(value: unknown): value is BrowserEngineSetting {
  return (BROWSER_ENGINE_SETTINGS as readonly unknown[]).includes(value);
}

function isProfileScope(value: unknown): value is BrowserProfileScope {
  return (BROWSER_PROFILE_SCOPES as readonly unknown[]).includes(value);
}

function isIdentityMode(value: unknown): value is BrowserIdentityMode {
  return (BROWSER_IDENTITY_MODES as readonly unknown[]).includes(value);
}

/**
 * Fold one layer's `browser:` block. Invalid values throw at load, like `computer_use:`;
 * `memory_saver.idle_hours` is rounded and clamped to 1-168 instead.
 */
export function normalizeBrowserConfig(
  raw: YamlBrowserConfig | null | undefined,
  current: NormalizedBrowserConfig,
): NormalizedBrowserConfig {
  if (raw === null || raw === undefined) return current;
  if (!isMapping(raw)) throw new Error('config.yaml: browser must be a mapping');
  const block: Record<string, unknown> = raw;
  const next: NormalizedBrowserConfig = {
    ...current,
    memorySaver: { ...current.memorySaver },
    agentAccess: { ...current.agentAccess, projects: { ...current.agentAccess.projects } },
  };

  const engine = block.engine;
  if (engine !== undefined) {
    if (!isEngineSetting(engine)) {
      throw new Error(`config.yaml: browser.engine must be one of auto, bundled, external (got: ${String(engine)})`);
    }
    next.engine = engine;
  }
  const executable = block.executable;
  if (executable !== undefined) {
    if (typeof executable !== 'string' || !isAbsolute(executable)) {
      throw new Error(`config.yaml: browser.executable must be an absolute path (got: ${String(executable)})`);
    }
    next.executable = executable;
  }
  const sandbox = block.sandbox;
  if (sandbox !== undefined) {
    if (typeof sandbox !== 'boolean') {
      throw new Error(`config.yaml: browser.sandbox must be true or false (got: ${String(sandbox)})`);
    }
    next.sandbox = sandbox;
  }
  const value = block.max_tabs;
  if (value !== undefined) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < BROWSER_MAX_TABS_MIN || value > BROWSER_MAX_TABS_MAX) {
      throw new Error(
        `config.yaml: browser.max_tabs must be a whole number from ${BROWSER_MAX_TABS_MIN} to ${BROWSER_MAX_TABS_MAX} (got: ${String(value)})`,
      );
    }
    next.maxTabs = value;
  }
  const saver = block.memory_saver;
  if (saver !== undefined) {
    if (!isMapping(saver)) throw new Error('config.yaml: browser.memory_saver must be a mapping');
    if (saver.enabled !== undefined) {
      if (typeof saver.enabled !== 'boolean') {
        throw new Error(`config.yaml: browser.memory_saver.enabled must be true or false (got: ${String(saver.enabled)})`);
      }
      next.memorySaver.enabled = saver.enabled;
    }
    if (saver.idle_hours !== undefined) {
      const hours = saver.idle_hours;
      if (typeof hours !== 'number' || !Number.isFinite(hours)) {
        throw new Error(`config.yaml: browser.memory_saver.idle_hours must be a number of hours (got: ${String(hours)})`);
      }
      next.memorySaver.idleHours = Math.min(BROWSER_IDLE_HOURS_MAX, Math.max(BROWSER_IDLE_HOURS_MIN, Math.round(hours)));
    }
  }
  const defaultProfile = block.default_profile;
  if (defaultProfile !== undefined) {
    if (typeof defaultProfile !== 'string' || defaultProfile.trim() === '') {
      throw new Error(`config.yaml: browser.default_profile must be a profile id (got: ${String(defaultProfile)})`);
    }
    next.defaultProfile = defaultProfile.trim();
  }
  const scope = block.profile_scope;
  if (scope !== undefined) {
    if (!isProfileScope(scope)) {
      throw new Error(`config.yaml: browser.profile_scope must be one of shared, project, workspace (got: ${String(scope)})`);
    }
    next.profileScope = scope;
  }
  const identity = block.identity;
  if (identity !== undefined) {
    if (!isIdentityMode(identity)) {
      throw new Error(`config.yaml: browser.identity must be one of standard, chrome (got: ${String(identity)})`);
    }
    next.identity = identity;
  }
  const access = block.agent_access;
  if (access !== undefined) normalizeAgentAccess(access, next.agentAccess);
  const cookieImport = block.cookie_import;
  if (cookieImport !== undefined) {
    if (typeof cookieImport !== 'boolean') {
      throw new Error(`config.yaml: browser.cookie_import must be true or false (got: ${String(cookieImport)})`);
    }
    next.cookieImport = cookieImport;
    next.cookieImportSet = true;
  }
  const extensions = block.extensions;
  if (extensions !== undefined) {
    if (typeof extensions !== 'boolean') {
      throw new Error(`config.yaml: browser.extensions must be true or false (got: ${String(extensions)})`);
    }
    next.extensions = extensions;
    next.extensionsSet = true;
  }
  // PAN-6047: an invalid network value falls back with a warning instead of failing the load.
  next.network = normalizeBrowserNetwork(block.network, current.network);
  // PAN-6050: an invalid desktop value falls back the same way.
  next.desktop = normalizeBrowserDesktop(block.desktop, current.desktop);
  return normalizeGeneralSettings(block, next);
}

/**
 * Folds one layer's `browser.desktop` block onto `current` (PAN-6050 D-20). Like
 * `browser.network`, an invalid value keeps the current value and logs one warning per key.
 */
export function normalizeBrowserDesktop(
  raw: unknown,
  current: NormalizedBrowserDesktop,
  warn: (message: string) => void = (message) => console.warn(message),
): NormalizedBrowserDesktop {
  if (raw === undefined || raw === null) return current;
  if (!isMapping(raw)) {
    warn(`config.yaml: browser.desktop must be a mapping (got: ${String(raw)}); using the defaults`);
    return current;
  }
  const next = { ...current };
  const nativeRender = raw.native_render;
  if (nativeRender !== undefined) {
    if (typeof nativeRender === 'boolean') next.nativeRender = nativeRender;
    else warn(`config.yaml: browser.desktop.native_render must be true or false (got: ${String(nativeRender)}); using ${String(next.nativeRender)}`);
  }
  const previewTunnel = raw.preview_tunnel;
  if (previewTunnel !== undefined) {
    if (typeof previewTunnel === 'boolean') {
      next.previewTunnel = previewTunnel;
      next.previewTunnelSet = true;
    } else {
      warn(`config.yaml: browser.desktop.preview_tunnel must be true or false (got: ${String(previewTunnel)}); using ${String(next.previewTunnel)}`);
    }
  }
  return next;
}

function normalizeAgentAccess(access: unknown, next: NormalizedBrowserAgentAccess): void {
  if (!isMapping(access)) throw new Error('config.yaml: browser.agent_access must be a mapping');
  if (access.enabled !== undefined) {
    if (typeof access.enabled !== 'boolean') {
      throw new Error(`config.yaml: browser.agent_access.enabled must be true or false (got: ${String(access.enabled)})`);
    }
    next.enabled = access.enabled;
    next.enabledSet = true;
  }
  if (access.projects !== undefined) {
    if (!isMapping(access.projects)) throw new Error('config.yaml: browser.agent_access.projects must be a mapping');
    for (const [project, value] of Object.entries(access.projects)) {
      if (typeof value !== 'boolean') {
        throw new Error(`config.yaml: browser.agent_access.projects.${project} must be true or false (got: ${String(value)})`);
      }
      next.projects[project] = value;
    }
  }
  const network = access.private_network;
  if (network !== undefined) {
    if (!(BROWSER_AGENT_PRIVATE_NETWORK_SETTINGS as readonly unknown[]).includes(network)) {
      throw new Error(
        `config.yaml: browser.agent_access.private_network must be one of loopback, all, none (got: ${String(network)})`,
      );
    }
    next.privateNetwork = network as BrowserAgentPrivateNetworkSetting;
  }
}

/** PAN-6039 §6.5: the General keys. Invalid values throw at load, like the keys above. */
function normalizeGeneralSettings(block: Record<string, unknown>, next: NormalizedBrowserConfig): NormalizedBrowserConfig {
  const oneOf = <T>(key: string, value: unknown, allowed: readonly T[]): T => {
    if (!(allowed as readonly unknown[]).includes(value)) {
      throw new Error(`config.yaml: browser.${key} must be one of ${allowed.join(', ')} (got: ${String(value)})`);
    }
    return value as T;
  };
  if (block.search_engine !== undefined) next.searchEngine = oneOf('search_engine', block.search_engine, BROWSER_SEARCH_ENGINES);
  const custom = block.custom_search_url;
  if (custom !== undefined && custom !== null) {
    if (typeof custom !== 'string' || (custom.trim() !== '' && !isValidSearchUrlTemplate(custom.trim()))) {
      throw new Error(`config.yaml: browser.custom_search_url must be an http(s) URL with %s where the query goes (got: ${String(custom)})`);
    }
    next.customSearchUrl = custom.trim();
  }
  if (block.open_links_in !== undefined) next.openLinksIn = oneOf('open_links_in', block.open_links_in, BROWSER_OPEN_LINKS_IN);
  const homePage = block.home_page;
  if (homePage !== undefined) {
    if (homePage !== null && !isBrowserHomePage(homePage)) {
      throw new Error(`config.yaml: browser.home_page must be an http(s) URL of at most ${BROWSER_URL_MAX_LENGTH} characters (got: ${String(homePage)})`);
    }
    next.homePage = homePage;
  }
  if (block.default_zoom !== undefined) next.defaultZoom = oneOf('default_zoom', block.default_zoom, BROWSER_ZOOM_PERCENTS);
  if (block.default_appearance !== undefined) {
    next.defaultAppearance = oneOf('default_appearance', block.default_appearance, BROWSER_APPEARANCES);
  }
  const viewport = block.default_viewport;
  if (viewport !== undefined) {
    const setting = typeof viewport === 'string' ? parseBrowserViewportSetting(viewport) : null;
    if (setting === null) {
      throw new Error(
        `config.yaml: browser.default_viewport must be fill, preset:<id>[:landscape] or freeform:<width>x<height> (got: ${String(viewport)})`,
      );
    }
    next.defaultViewport = setting;
  }
  const downloads = block.downloads_dir;
  if (downloads !== undefined) {
    if (typeof downloads !== 'string' || !isAbsolute(downloads)) {
      throw new Error(`config.yaml: browser.downloads_dir must be an absolute path (got: ${String(downloads)})`);
    }
    next.downloadsDir = downloads;
  }
  const keepSession = block.keep_session_cookies;
  if (keepSession !== undefined) {
    if (typeof keepSession !== 'boolean') {
      throw new Error(`config.yaml: browser.keep_session_cookies must be true or false (got: ${String(keepSession)})`);
    }
    next.keepSessionCookies = keepSession;
  }
  return normalizeCaptureSettings(block, normalizePasswordSettings(block, next));
}

/** PAN-6046 (P10) D-18: the two saved-password keys. Invalid values throw at load. */
function normalizePasswordSettings(block: Record<string, unknown>, next: NormalizedBrowserConfig): NormalizedBrowserConfig {
  const offer = block.offer_to_save_passwords;
  if (offer !== undefined) {
    if (typeof offer !== 'boolean') {
      throw new Error(`config.yaml: browser.offer_to_save_passwords must be true or false (got: ${String(offer)})`);
    }
    next.offerToSavePasswords = offer;
  }
  const fillReauth = block.password_fill_reauth;
  if (fillReauth !== undefined) {
    if (typeof fillReauth !== 'boolean') {
      throw new Error(`config.yaml: browser.password_fill_reauth must be true or false (got: ${String(fillReauth)})`);
    }
    next.passwordFillReauth = fillReauth;
  }
  return next;
}

/** PAN-6052 (P16) D-3, D-5, D-7: the Captures keys. Invalid values throw at load. */
function normalizeCaptureSettings(block: Record<string, unknown>, next: NormalizedBrowserConfig): NormalizedBrowserConfig {
  const days = block.capture_retention_days;
  if (days !== undefined) {
    const { min, max } = BROWSER_CAPTURE_RETENTION_DAYS;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < min || days > max) {
      throw new Error(`config.yaml: browser.capture_retention_days must be a whole number from ${min} to ${max} (got: ${String(days)})`);
    }
    next.captureRetentionDays = days;
  }
  const rate = block.recording_frame_rate;
  if (rate !== undefined) {
    if (!(BROWSER_RECORDING_FRAME_RATES as readonly unknown[]).includes(rate)) {
      throw new Error(`config.yaml: browser.recording_frame_rate must be ${BROWSER_RECORDING_FRAME_RATES.join(' or ')} (got: ${String(rate)})`);
    }
    next.recordingFrameRate = rate as BrowserRecordingFrameRate;
  }
  const showInput = block.recording_show_input;
  if (showInput !== undefined) {
    if (typeof showInput !== 'boolean') {
      throw new Error(`config.yaml: browser.recording_show_input must be true or false (got: ${String(showInput)})`);
    }
    next.recordingShowInput = showInput;
  }
  return next;
}
