// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/extensions/native-messaging/browser-extension-native-host-locations.ts @ de3f42867ac412d2f819a023a62149933c69a937
// upstream: src/main/browser/extensions/native-messaging/browser-extension-native-host-lookup.ts @ de3f42867ac412d2f819a023a62149933c69a937
//
// PAN-6048 (browser epic PAN-6035, pillar P12, PRD §5.7, D-18): native-messaging hosts. Chromium
// launches hosts itself, so Overdeck only has to make their manifests visible: Chromium reads user
// host manifests from `<user-data-dir>/NativeMessagingHosts` (probe P4, Linux). At each partition
// open, `linkNativeHosts` copies there every host manifest found in Orca's lookup order whose
// `allowed_origins` names an extension turned on in the profile, and removes copies it wrote before
// that no longer qualify (it lists them in `.overdeck-written`). Ported as is: the folder lookup
// order and Chrome's manifest checks. Overdeck adaptations: Overdeck's own folder is
// `~/.overdeck/browser/extensions/NativeMessagingHosts`; the Windows registry is not read: CP-12B
// was not run (no Windows machine), so Windows ships its fallback message; on macOS CP-12C was not
// run either, so copies also go to `~/Library/Application Support/Chromium/NativeMessagingHosts`
// when no file of that name exists there (the CP-12C fallback), recorded for removal. Orca's host
// process supervisor is not ported: Chromium starts hosts itself.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';

/** Chrome's rule (NativeMessagingHostManifest::IsValidName). */
const HOST_NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const HOSTS_FOLDER = 'NativeMessagingHosts';
const WRITTEN_LIST = '.overdeck-written';

/** Shown in an extension's Details on Windows (CP-12B fallback). */
export const NATIVE_MESSAGING_WINDOWS_MESSAGE = 'Native messaging is not available on Windows in this release.';

export function isValidNativeHostName(name: string): boolean {
  return HOST_NAME.test(name);
}

export interface NativeHostManifest {
  readonly name: string;
  readonly path: string;
  readonly allowedOrigins: readonly { readonly host: string; readonly path: RegExp }[];
}

export interface NativeHostEnvironment {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  /** `~/.overdeck/browser/extensions`: Overdeck's own host folder is under it. */
  readonly extensionsDir: string;
  /** Linux: $XDG_CONFIG_HOME, which Chromium browsers use instead of ~/.config when set. */
  readonly xdgConfigHome?: string;
}

// User data folders under ~/Library/Application Support; Chrome and Chromium also have system ones.
const MAC_OTHER_BROWSERS = ['BraveSoftware/Brave-Browser', 'Microsoft Edge', 'Vivaldi', 'Arc/User Data', 'net.imput.helium', 'com.operasoftware.Opera'];
// User data folders under ~/.config.
const LINUX_OTHER_BROWSERS = ['BraveSoftware/Brave-Browser', 'microsoft-edge', 'vivaldi', 'net.imput.helium', 'opera'];

/** Folders host manifests are looked up in, in order (none on Windows, CP-12B). */
export function nativeHostManifestFolders(env: NativeHostEnvironment): string[] {
  const own = posix.join(env.extensionsDir, HOSTS_FOLDER);
  if (env.platform === 'win32') return [];
  if (env.platform === 'darwin') {
    const support = posix.join(env.homeDir, 'Library/Application Support');
    const hosts = (base: string): string => posix.join(base, HOSTS_FOLDER);
    return [
      own,
      hosts(posix.join(support, 'Google/Chrome')),
      hosts(posix.join(support, 'Chromium')),
      '/Library/Google/Chrome/NativeMessagingHosts',
      '/Library/Application Support/Chromium/NativeMessagingHosts',
      ...MAC_OTHER_BROWSERS.map((browser) => hosts(posix.join(support, browser))),
    ];
  }
  const config = env.xdgConfigHome && posix.isAbsolute(env.xdgConfigHome) ? env.xdgConfigHome : posix.join(env.homeDir, '.config');
  const hosts = (browser: string): string => posix.join(config, browser, HOSTS_FOLDER);
  return [
    own,
    hosts('google-chrome'),
    hosts('chromium'),
    '/etc/opt/chrome/native-messaging-hosts',
    '/etc/chromium/native-messaging-hosts',
    ...LINUX_OTHER_BROWSERS.map(hosts),
  ];
}

function originPattern(entry: unknown): { host: string; path: RegExp } | null {
  if (typeof entry !== 'string') {
    return null;
  }
  const match = /^chrome-extension:\/\/([^/]*)(\/.*)$/.exec(entry);
  const host = match?.[1]?.toLowerCase() ?? '';
  // Why refuse wildcards: Chrome requires a fixed list of extensions, never a pattern over them.
  if (!match || host === '' || host.includes('*')) {
    return null;
  }
  const glob = (match[2] ?? '')
    .split('')
    .map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[\\^$.+()[\]{}|]/g, '\\$&')))
    .join('');
  return { host, path: new RegExp(`^${glob}$`) };
}

/** Chrome's manifest checks; any bad field makes the whole file unusable. */
export function parseNativeHostManifest(text: string): NativeHostManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const fields: Record<string, unknown> = { ...parsed };
  const { name, description, type, path, allowed_origins: origins } = fields;
  if (
    typeof name !== 'string' ||
    !isValidNativeHostName(name) ||
    typeof description !== 'string' ||
    description === '' ||
    type !== 'stdio' ||
    typeof path !== 'string' ||
    path === '' ||
    !Array.isArray(origins)
  ) {
    return null;
  }
  const allowedOrigins = origins.map(originPattern);
  if (allowedOrigins.some((pattern) => pattern === null)) {
    return null;
  }
  return { name, path, allowedOrigins: allowedOrigins.filter((pattern) => pattern !== null) };
}

export function nativeHostManifestAllows(manifest: NativeHostManifest, extensionId: string): boolean {
  return manifest.allowedOrigins.some((pattern) => pattern.host === extensionId && pattern.path.test('/'));
}

export interface NativeHostFsDeps {
  /** Null when missing, unreadable or over 1 MiB. */
  readonly readText: (path: string) => Promise<string | null>;
  readonly isFile: (path: string) => Promise<boolean>;
  readonly listDir: (path: string) => Promise<readonly string[]>;
}

export const defaultNativeHostFsDeps: NativeHostFsDeps = {
  readText: async (path) => {
    try {
      if ((await stat(path)).size > MAX_MANIFEST_BYTES) return null;
      return await readFile(path, 'utf8');
    } catch {
      return null;
    }
  },
  isFile: async (path) => {
    try {
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  },
  listDir: (path) => readdir(path).catch(() => []),
};

/** One usable host manifest and the text it was read from. */
export interface FoundNativeHost {
  readonly manifest: NativeHostManifest;
  readonly text: string;
  readonly manifestPath: string;
}

/**
 * Every usable host manifest in lookup order: valid, named as its file, with an absolute program
 * path that exists (Chromium allows a relative path on Windows only). Like Orca, a broken or stale
 * manifest in one folder falls through to the next; the first usable one of each name wins.
 */
export async function findNativeHosts(env: NativeHostEnvironment, fs: NativeHostFsDeps = defaultNativeHostFsDeps): Promise<FoundNativeHost[]> {
  const found = new Map<string, FoundNativeHost>();
  for (const folder of nativeHostManifestFolders(env)) {
    for (const entry of await fs.listDir(folder)) {
      const name = entry.endsWith('.json') ? entry.slice(0, -'.json'.length) : '';
      if (!isValidNativeHostName(name) || found.has(name)) continue;
      const manifestPath = posix.join(folder, entry);
      const text = await fs.readText(manifestPath);
      const manifest = text === null ? null : parseNativeHostManifest(text);
      if (!manifest || manifest.name !== name || !posix.isAbsolute(manifest.path) || !(await fs.isFile(manifest.path))) continue;
      found.set(name, { manifest, text: text ?? '', manifestPath });
    }
  }
  return [...found.values()];
}

async function readWritten(path: string): Promise<string[]> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && isValidNativeHostName(entry)) : [];
  } catch {
    return [];
  }
}

/**
 * Writes `<folder>/<name>.json` for each qualifying host, never over a file Overdeck did not write,
 * and removes earlier copies that no longer qualify. `writtenListPath` records what Overdeck wrote.
 */
async function syncFolder(folder: string, writtenListPath: string, qualifying: readonly FoundNativeHost[]): Promise<string[]> {
  const previous = new Set(await readWritten(writtenListPath));
  const written: string[] = [];
  const wanted = new Set(qualifying.map((host) => host.manifest.name));
  for (const name of previous) {
    if (!wanted.has(name)) await rm(posix.join(folder, `${name}.json`), { force: true });
  }
  if (qualifying.length > 0) await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const host of qualifying) {
    const target = posix.join(folder, `${host.manifest.name}.json`);
    const existing = await readFile(target, 'utf8').catch(() => null);
    if (existing !== null && !previous.has(host.manifest.name)) continue;
    if (existing !== host.text) await writeFile(target, host.text, { mode: 0o600 });
    written.push(host.manifest.name);
  }
  if (written.length > 0 || previous.size > 0) {
    await mkdir(posix.dirname(writtenListPath), { recursive: true, mode: 0o700 });
    await writeFile(writtenListPath, `${JSON.stringify(written)}\n`, { mode: 0o600 });
  }
  return written;
}

/**
 * D-18: makes the host manifests of `enabledIds` visible to the partition's Chromium and removes
 * stale copies. Returns the names now linked. Does nothing on Windows (CP-12B fallback).
 */
export async function linkNativeHosts(
  partitionDir: string,
  enabledIds: readonly string[],
  env: NativeHostEnvironment,
  fs: NativeHostFsDeps = defaultNativeHostFsDeps,
): Promise<string[]> {
  if (env.platform === 'win32') return [];
  const qualifying = (await findNativeHosts(env, fs)).filter((host) => enabledIds.some((id) => nativeHostManifestAllows(host.manifest, id)));
  const folder = posix.join(partitionDir, HOSTS_FOLDER);
  const linked = await syncFolder(folder, posix.join(folder, WRITTEN_LIST), qualifying);
  if (env.platform === 'darwin') {
    // CP-12C fallback: Chromium's user folder, never over a file Overdeck did not write.
    const chromium = posix.join(env.homeDir, 'Library/Application Support/Chromium', HOSTS_FOLDER);
    await syncFolder(chromium, posix.join(env.extensionsDir, 'native-hosts-written-macos.json'), qualifying);
  }
  return linked;
}

/** The hosts an extension's Details list, and the platform note when native messaging is unavailable. */
export async function describeNativeHosts(
  extensionId: string,
  env: NativeHostEnvironment,
  fs: NativeHostFsDeps = defaultNativeHostFsDeps,
): Promise<{ readonly hosts: { readonly name: string; readonly found: boolean }[]; readonly message: string | null }> {
  if (env.platform === 'win32') return { hosts: [], message: NATIVE_MESSAGING_WINDOWS_MESSAGE };
  const hosts = (await findNativeHosts(env, fs))
    .filter((host) => nativeHostManifestAllows(host.manifest, extensionId))
    .map((host) => ({ name: host.manifest.name, found: true }));
  return { hosts, message: null };
}
