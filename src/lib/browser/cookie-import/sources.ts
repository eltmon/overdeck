// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/Sources.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/sources/browser-cookie-source-profiles.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.3, D-2, D-6): this file keeps t3code's source definitions, path
// context, profile discovery and cookie-database resolution; installed/running checks and cookie
// counts move to source-state.ts. Comet comes from Orca. Chrome, Chromium, Edge, Brave and Vivaldi
// gain Windows roots under %LOCALAPPDATA%, and Opera's Windows root is under %APPDATA%
// (`appDataSegments`). `listSourceProfiles` returns `{ directory, name }` only: counting means
// copying each database, which source-state.ts does. Safari's profile list (`SafariTabs.db`) is
// read from a private copy, never in place (NFR-2). `resolveCookieDatabase` refuses a profile
// directory that the listing does not return (t3code enforced this in its service).
import {
  type BrowserCookieImportEngine,
  type BrowserCookieImportSourceId,
} from '@overdeck/contracts';
import { Effect, FileSystem, Path, Schema } from 'effect';

import { openDatabase } from '../../database/driver.js';
import * as HostProcess from '../host-process.js';
import { CookieDatabaseReadError, copyCookieDatabase } from './cookie-database.js';

export interface BrowserCookieImportPathContext {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly linuxConfigHome: string;
  readonly linuxChromeConfigHome: string;
  readonly appData: string | undefined;
  readonly localAppData: string | undefined;
}

export interface BrowserCookieImportSourceDefinition {
  readonly id: BrowserCookieImportSourceId;
  readonly name: string;
  readonly engine: BrowserCookieImportEngine;
  readonly platforms: ReadonlyArray<NodeJS.Platform>;
  readonly userDataDirectory: (context: BrowserCookieImportPathContext) => string | undefined;
  readonly alternateLinuxRoots?: (context: BrowserCookieImportPathContext) => ReadonlyArray<string>;
  readonly keychainService?: string;
  readonly keychainAccount?: string;
  readonly linuxSecretApplication?: string;
}

/** One profile of a source, as discovered. Absolute for profiles outside the source's root. */
export interface SourceProfileEntry {
  readonly directory: string;
  readonly name: string;
}

/** The requested profile directory is not one the source lists (no path traversal). */
export class UnknownSourceProfileError extends Schema.TaggedErrorClass<UnknownSourceProfileError>()('UnknownSourceProfileError', {
  sourceId: Schema.String,
  profileDirectory: Schema.String,
}) {
  override get message(): string {
    return `${this.sourceId} has no profile ${this.profileDirectory}`;
  }
}

const macApplicationSupport = (context: BrowserCookieImportPathContext, ...segments: ReadonlyArray<string>) =>
  context.path.join(context.home, 'Library', 'Application Support', ...segments);

const chromiumSource = (input: {
  readonly id: BrowserCookieImportSourceId;
  readonly name: string;
  readonly keychainService: string;
  readonly keychainAccount: string;
  readonly macSegments: ReadonlyArray<string>;
  readonly linuxSegments?: ReadonlyArray<string>;
  readonly linuxSecretApplication?: string;
  /** Under %LOCALAPPDATA%. */
  readonly windowsSegments?: ReadonlyArray<string>;
  /** Under %APPDATA% (Opera). */
  readonly appDataSegments?: ReadonlyArray<string>;
}): BrowserCookieImportSourceDefinition => ({
  id: input.id,
  name: input.name,
  engine: 'chromium',
  platforms: [
    'darwin' as NodeJS.Platform,
    ...(input.linuxSegments ? ['linux' as NodeJS.Platform] : []),
    ...(input.windowsSegments || input.appDataSegments ? ['win32' as NodeJS.Platform] : []),
  ],
  keychainService: input.keychainService,
  keychainAccount: input.keychainAccount,
  ...(input.linuxSecretApplication === undefined ? {} : { linuxSecretApplication: input.linuxSecretApplication }),
  userDataDirectory: (context) => {
    if (context.platform === 'darwin') return macApplicationSupport(context, ...input.macSegments);
    if (context.platform === 'win32') {
      if (input.appDataSegments) {
        return context.appData ? context.path.join(context.appData, ...input.appDataSegments) : undefined;
      }
      return input.windowsSegments && context.localAppData
        ? context.path.join(context.localAppData, ...input.windowsSegments)
        : undefined;
    }
    return input.linuxSegments
      ? context.path.join(
          input.id === 'chrome' || input.id === 'chromium' ? context.linuxChromeConfigHome : context.linuxConfigHome,
          ...input.linuxSegments,
        )
      : undefined;
  },
});

export const BROWSER_COOKIE_IMPORT_SOURCES: ReadonlyArray<BrowserCookieImportSourceDefinition> = [
  // Chrome 127+ app-bound encryption blocks other processes on Windows; source-state.ts detects it.
  chromiumSource({
    id: 'chrome',
    name: 'Chrome',
    keychainService: 'Chrome Safe Storage',
    keychainAccount: 'Chrome',
    macSegments: ['Google', 'Chrome'],
    linuxSegments: ['google-chrome'],
    linuxSecretApplication: 'chrome',
    windowsSegments: ['Google', 'Chrome', 'User Data'],
  }),
  chromiumSource({
    id: 'chromium',
    name: 'Chromium',
    keychainService: 'Chromium Safe Storage',
    keychainAccount: 'Chromium',
    macSegments: ['Chromium'],
    linuxSegments: ['chromium'],
    linuxSecretApplication: 'chromium',
    windowsSegments: ['Chromium', 'User Data'],
  }),
  chromiumSource({
    id: 'edge',
    name: 'Microsoft Edge',
    keychainService: 'Microsoft Edge Safe Storage',
    keychainAccount: 'Microsoft Edge',
    macSegments: ['Microsoft Edge'],
    linuxSegments: ['microsoft-edge'],
    linuxSecretApplication: 'msedge',
    windowsSegments: ['Microsoft', 'Edge', 'User Data'],
  }),
  chromiumSource({
    id: 'brave',
    name: 'Brave',
    keychainService: 'Brave Safe Storage',
    keychainAccount: 'Brave',
    macSegments: ['BraveSoftware', 'Brave-Browser'],
    linuxSegments: ['BraveSoftware', 'Brave-Browser'],
    linuxSecretApplication: 'brave',
    windowsSegments: ['BraveSoftware', 'Brave-Browser', 'User Data'],
  }),
  chromiumSource({
    id: 'vivaldi',
    name: 'Vivaldi',
    keychainService: 'Vivaldi Safe Storage',
    keychainAccount: 'Vivaldi',
    macSegments: ['Vivaldi'],
    linuxSegments: ['vivaldi'],
    // Vivaldi stores its Linux libsecret key under Chrome's application name.
    linuxSecretApplication: 'chrome',
    windowsSegments: ['Vivaldi', 'User Data'],
  }),
  chromiumSource({
    id: 'opera',
    name: 'Opera',
    keychainService: 'Opera Safe Storage',
    keychainAccount: 'Opera',
    macSegments: ['com.operasoftware.Opera'],
    linuxSegments: ['opera'],
    linuxSecretApplication: 'opera',
    appDataSegments: ['Opera Software', 'Opera Stable'],
  }),
  chromiumSource({
    id: 'arc',
    name: 'Arc',
    keychainService: 'Arc Safe Storage',
    keychainAccount: 'Arc',
    macSegments: ['Arc', 'User Data'],
  }),
  chromiumSource({
    id: 'helium',
    name: 'Helium',
    keychainService: 'Helium Storage Key',
    keychainAccount: 'Helium',
    macSegments: ['net.imput.helium'],
    linuxSegments: ['net.imput.helium'],
    windowsSegments: ['imput', 'Helium', 'User Data'],
    // Helium retains Chromium's libsecret application name on Linux.
    linuxSecretApplication: 'chromium',
  }),
  chromiumSource({
    id: 'comet',
    name: 'Comet',
    keychainService: 'Comet Safe Storage',
    keychainAccount: 'Comet',
    macSegments: ['Comet'],
    windowsSegments: ['Perplexity', 'Comet', 'User Data'],
  }),
  {
    id: 'safari',
    name: 'Safari',
    engine: 'safari',
    platforms: ['darwin'],
    userDataDirectory: (context) =>
      context.platform === 'darwin'
        ? context.path.join(context.home, 'Library', 'Containers', 'com.apple.Safari', 'Data', 'Library', 'Cookies')
        : undefined,
  },
  {
    id: 'firefox',
    name: 'Firefox',
    engine: 'firefox',
    platforms: ['darwin', 'win32', 'linux'],
    userDataDirectory: (context) => {
      if (context.platform === 'darwin') return macApplicationSupport(context, 'Firefox');
      if (context.platform === 'win32') {
        return context.appData ? context.path.join(context.appData, 'Mozilla', 'Firefox') : undefined;
      }
      return context.path.join(context.home, '.mozilla', 'firefox');
    },
    alternateLinuxRoots: (context) => [context.path.join(context.home, 'snap', 'firefox', 'common', '.mozilla', 'firefox')],
  },
  {
    id: 'zen',
    name: 'Zen',
    engine: 'firefox',
    platforms: ['darwin', 'win32', 'linux'],
    userDataDirectory: (context) => {
      if (context.platform === 'darwin') return macApplicationSupport(context, 'zen');
      if (context.platform === 'win32') {
        return context.appData ? context.path.join(context.appData, 'zen') : undefined;
      }
      return context.path.join(context.linuxConfigHome, 'zen');
    },
    alternateLinuxRoots: (context) => [
      context.path.join(context.home, '.zen'),
      context.path.join(context.home, '.var', 'app', 'app.zen_browser.zen', 'zen'),
    ],
  },
];

export function findCookieImportSource(id: string): BrowserCookieImportSourceDefinition | undefined {
  return BROWSER_COOKIE_IMPORT_SOURCES.find((source) => source.id === id);
}

const cookieDatabaseCandidatePaths = (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  profileDirectory: string,
): ReadonlyArray<string> => {
  const root = definition.userDataDirectory(context);
  if (root === undefined) return [];
  const profilePath = context.path.isAbsolute(profileDirectory) ? profileDirectory : context.path.join(root, profileDirectory);
  if (definition.engine === 'firefox') return [context.path.join(profilePath, 'cookies.sqlite')];
  if (definition.engine === 'safari') return [context.path.join(profilePath, 'Cookies.binarycookies')];
  // Prefer Chromium 96+'s Network/Cookies; upgrades leave the pre-96 Cookies file behind.
  return [context.path.join(profilePath, 'Network', 'Cookies'), context.path.join(profilePath, 'Cookies')];
};

const databaseFileExists = Effect.fnUntraced(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(path).pipe(
    Effect.map((info) => info.type === 'File'),
    Effect.orElseSucceed(() => false),
  );
});

/** The cookie database of a profile directory, without checking the listing. */
export const findCookieDatabase = Effect.fnUntraced(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  profileDirectory: string,
) {
  for (const candidate of cookieDatabaseCandidatePaths(definition, context, profileDirectory)) {
    if (yield* databaseFileExists(candidate)) return candidate;
  }
  return undefined;
});

/** Install* sections select defaults, not profiles; only ProfileN blocks describe profiles. */
export function parseFirefoxProfiles(ini: string, path: Path.Path, root: string): ReadonlyArray<SourceProfileEntry> {
  const profiles: SourceProfileEntry[] = [];
  let current: { name?: string; path?: string; isRelative?: string } | null = null;

  const flush = () => {
    if (current?.path) {
      const candidate = current.path;
      const isRelative = current.isRelative === undefined || current.isRelative === '1';
      const validIsRelative = current.isRelative === undefined || /^[01]$/.test(current.isRelative);
      if (!validIsRelative || candidate.includes('\u0000')) {
        current = null;
        return;
      }

      let directory: string | undefined;
      if (isRelative) {
        if (!path.isAbsolute(candidate)) {
          const resolved = path.resolve(root, candidate);
          const relative = path.relative(root, resolved);
          const escapesRoot = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
          if (!escapesRoot) directory = path.normalize(candidate);
        }
      } else if (path.isAbsolute(candidate)) {
        // IsRelative=0 permits custom roots outside Firefox's standard directory.
        directory = path.normalize(candidate);
      }

      if (directory !== undefined) profiles.push({ directory, name: current.name?.trim() || directory });
    }
    current = null;
  };

  for (const rawLine of ini.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      flush();
      current = /^\[Profile\d+\]$/i.test(line) ? {} : null;
      continue;
    }
    if (!current) continue;
    const separator = line.indexOf('=');
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === 'name') current.name = value;
    if (key === 'path') current.path = value;
    if (key === 'isrelative') current.isRelative = value;
  }
  flush();
  return profiles;
}

/** Paths the sources resolve against: the running process unless HostProcess references are replaced. */
export const sourcePathContext = Effect.gen(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = environment.HOME ?? environment.USERPROFILE ?? '';
  const xdgConfigHome = environment.XDG_CONFIG_HOME;
  const linuxConfigHome = xdgConfigHome && path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(home, '.config');
  const chromeConfigHome = environment.CHROME_CONFIG_HOME;
  return {
    path,
    platform,
    home,
    linuxConfigHome,
    linuxChromeConfigHome: chromeConfigHome && path.isAbsolute(chromeConfigHome) ? chromeConfigHome : linuxConfigHome,
    appData: environment.APPDATA,
    localAppData: environment.LOCALAPPDATA,
  } satisfies BrowserCookieImportPathContext;
});

const LocalState = Schema.Struct({
  profile: Schema.optional(
    Schema.Struct({
      info_cache: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ name: Schema.optional(Schema.String) }))),
    }),
  ),
});
const decodeLocalState = Schema.decodeUnknownEffect(Schema.fromJsonString(LocalState));

export const isSafeProfileDirectory = (directory: string): boolean =>
  directory.length > 0 && directory !== '.' && directory !== '..' && !/[\\/]/.test(directory) && !directory.includes('\u0000');

interface SafariProfileRow {
  readonly title: string | null;
  readonly external_uuid: string;
}

const isSafariProfileRow = (row: unknown): row is SafariProfileRow =>
  typeof row === 'object' &&
  row !== null &&
  'external_uuid' in row &&
  typeof row.external_uuid === 'string' &&
  'title' in row &&
  (row.title === null || typeof row.title === 'string');

const isSafariProfileUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** Safari's declared profiles, read from a private copy of SafariTabs.db; empty when it cannot be read. */
const readSafariProfileRows = (metadata: string): Effect.Effect<ReadonlyArray<SafariProfileRow>> =>
  Effect.acquireUseRelease(
    Effect.tryPromise(() => copyCookieDatabase(metadata)),
    (copy) =>
      Effect.try({
        try: (): ReadonlyArray<SafariProfileRow> => {
          const database = openDatabase(copy.path);
          try {
            return database
              .prepare(
                'select title, external_uuid from bookmarks where parent = 0 and type = 1 and subtype = 2 and deleted = 0 order by order_index',
              )
              .all()
              .flatMap((row: unknown) => (isSafariProfileRow(row) ? [row] : []));
          } finally {
            database.close();
          }
        },
        catch: CookieDatabaseReadError.fromCause,
      }),
    (copy) => Effect.promise(() => copy.dispose()),
  ).pipe(Effect.orElseSucceed((): ReadonlyArray<SafariProfileRow> => []));

const listSafariProfiles = Effect.fnUntraced(function* (context: BrowserCookieImportPathContext, root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const library = context.path.dirname(root);
  const declared = yield* readSafariProfileRows(context.path.join(library, 'Safari', 'SafariTabs.db'));
  const defaultProfile = declared.find((profile) => profile.external_uuid === 'DefaultProfile');
  const profiles: SourceProfileEntry[] = [
    { directory: '.', name: defaultProfile ? defaultProfile.title?.trim() || 'Personal' : 'Safari' },
  ];
  const stores = context.path.join(library, 'WebKit', 'WebsiteDataStore');
  for (const profile of declared) {
    if (!isSafariProfileUuid(profile.external_uuid)) continue;
    profiles.push({
      directory: context.path.join(stores, profile.external_uuid.toLowerCase(), 'Cookies'),
      name: profile.title?.trim() || profile.external_uuid,
    });
  }
  // With readable metadata, avoid resurrecting deleted profiles left on disk.
  if (declared.length === 0) {
    const entries = yield* fileSystem.readDirectory(stores).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries.filter(isSafariProfileUuid).sort()) {
      const directory = context.path.join(stores, entry, 'Cookies');
      if (yield* databaseFileExists(context.path.join(directory, 'Cookies.binarycookies'))) {
        profiles.push({ directory, name: entry });
      }
    }
  }
  return profiles;
});

const withDatabase = (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  profiles: ReadonlyArray<SourceProfileEntry>,
) =>
  Effect.forEach(profiles, (profile) =>
    findCookieDatabase(definition, context, profile.directory).pipe(
      Effect.map((database) => (database === undefined ? undefined : profile)),
    ),
  ).pipe(Effect.map((found) => found.filter((profile) => profile !== undefined)));

const listSourceProfilesInDirectory = Effect.fnUntraced(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
): Effect.fn.Return<ReadonlyArray<SourceProfileEntry>, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = definition.userDataDirectory(context);
  if (root === undefined) return [];

  if (definition.engine === 'safari') return yield* listSafariProfiles(context, root);

  if (definition.engine === 'firefox') {
    const declared = yield* fileSystem.readFileString(context.path.join(root, 'profiles.ini')).pipe(
      Effect.map((ini) => parseFirefoxProfiles(ini, context.path, root)),
      Effect.orElseSucceed((): ReadonlyArray<SourceProfileEntry> => []),
    );
    // Declared profiles may be stale or never launched; scan for unlisted stores if none has a cookie database.
    if (declared.length > 0) {
      const found = yield* withDatabase(definition, context, declared);
      if (found.length > 0) return found;
    }
    const fallbackDirectory = context.platform === 'linux' ? root : context.path.join(root, 'Profiles');
    const scanned = yield* fileSystem
      .readDirectory(fallbackDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return yield* withDatabase(
      definition,
      context,
      scanned.map((entry) => ({
        directory: context.platform === 'linux' ? entry : context.path.join('Profiles', entry),
        name: entry,
      })),
    );
  }

  const declared = yield* fileSystem.readFileString(context.path.join(root, 'Local State')).pipe(
    Effect.flatMap(decodeLocalState),
    Effect.map((state) => Object.entries(state.profile?.info_cache ?? {})),
    // Browser metadata is user-writable; reject traversal segments before resolving cookie database paths.
    Effect.map((entries) => entries.filter(([directory]) => isSafeProfileDirectory(directory))),
    Effect.map((entries) => entries.map(([directory, info]) => ({ directory, name: info.name?.trim() || directory }))),
    Effect.orElseSucceed((): ReadonlyArray<SourceProfileEntry> => []),
  );
  if (declared.length > 0) return declared;

  const entries = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return yield* withDatabase(
    definition,
    context,
    entries.filter(isSafeProfileDirectory).map((directory) => ({ directory, name: directory })),
  );
});

/** Profiles of a source. Alternate-root (Linux Firefox snap/flatpak) profile paths stay absolute. */
export const listSourceProfiles = Effect.fn('BrowserCookieImportSources.listSourceProfiles')(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
): Effect.fn.Return<ReadonlyArray<SourceProfileEntry>, never, FileSystem.FileSystem> {
  if (definition.engine !== 'firefox' || context.platform !== 'linux') {
    return yield* listSourceProfilesInDirectory(definition, context);
  }
  const root = definition.userDataDirectory(context);
  if (root === undefined) return [];
  const roots = [root, ...(definition.alternateLinuxRoots?.(context) ?? [])];
  const profiles = new Map<string, SourceProfileEntry>();
  for (const directory of roots) {
    const found = yield* listSourceProfilesInDirectory({ ...definition, userDataDirectory: () => directory }, context);
    for (const profile of found) {
      const absolute = context.path.resolve(directory, profile.directory);
      if (!profiles.has(absolute)) profiles.set(absolute, directory === root ? profile : { ...profile, directory: absolute });
    }
  }
  return [...profiles.values()];
});

/**
 * The cookie database of a listed profile. Fails with `UnknownSourceProfileError` when
 * `profileDirectory` is not one the listing returns; `undefined` when the profile has no database.
 */
export const resolveCookieDatabase = Effect.fn('BrowserCookieImportSources.resolveCookieDatabase')(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  profileDirectory: string,
): Effect.fn.Return<string | undefined, UnknownSourceProfileError, FileSystem.FileSystem> {
  const profiles = yield* listSourceProfiles(definition, context);
  if (!profiles.some((profile) => profile.directory === profileDirectory)) {
    return yield* new UnknownSourceProfileError({ sourceId: definition.id, profileDirectory });
  }
  return yield* findCookieDatabase(definition, context, profileDirectory);
});
