// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/Sources.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
// upstream: packages/shared/src/HostProcess.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations (PRD §5.3 second paragraph, D-5, D-6): the installed and running checks of
// t3code Sources.ts, split from discovery (sources.ts). t3code counted cookies on a read-only open
// of the browser's own database; `countProfileCookies` counts on a private copy
// (`copyCookieDatabase`), caches the count by (path, mtime, size) so a repeat listing does not copy
// again, answers null on any error (a Windows EBUSY included), and counts Firefox CHIPS-partitioned
// cookies too, since Overdeck imports them. The Windows exclusive-open probe uses `fs/promises`
// (EBUSY means held) and the hostname, local addresses (from t3code HostProcess.Addresses), process
// liveness and the POSIX fcntl probe are injectable deps instead of HostProcess references.
// `appBoundKeyPresent` is new (Chrome 127+ on Windows, D-6). Safari counts come from its reader.
import { open } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { Effect, FileSystem, Stream } from 'effect';
import { ChildProcess } from 'effect/unstable/process';
import { ChildProcessSpawner } from 'effect/unstable/process/ChildProcessSpawner';

import { openDatabase } from '../../database/driver.js';
import * as HostProcess from '../host-process.js';
import { CookieDatabaseReadError, copyCookieDatabase, type CookieDatabaseCopy } from './cookie-database.js';
import {
  findCookieDatabase,
  listSourceProfiles,
  type BrowserCookieImportPathContext,
  type BrowserCookieImportSourceDefinition,
} from './sources.js';

export interface SourceStateDeps {
  /** This machine's hostname (Chromium SingletonLock owner). */
  readonly hostname?: () => string;
  /** This machine's addresses (Firefox lock owner). */
  readonly localAddresses?: () => Promise<ReadonlySet<string>>;
  /** `process.kill(pid, 0)`: throws ESRCH when no such process exists. */
  readonly signalProcess?: (pid: number, signal: 0) => void;
  /** Opens a file for writing and closes it; rejects with EBUSY when another process holds it (Windows). */
  readonly openForWrite?: (path: string) => Promise<void>;
  /** Whether a POSIX fcntl lock is held on the file (Firefox `.parentlock` on macOS). */
  readonly posixLockIsHeld?: (path: string) => Effect.Effect<boolean, never, ChildProcessSpawner>;
  readonly copyDatabase?: (source: string) => Promise<CookieDatabaseCopy>;
}

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;

/** Only ESRCH proves a stale lock; permission and unknown failures may still hide an active browser. */
const processIsAlive =
  (signalProcess: (pid: number, signal: 0) => void) =>
  (pid: number): boolean => {
    try {
      signalProcess(pid, 0);
      return true;
    } catch (cause) {
      return errorCode(cause) !== 'ESRCH';
    }
  };

const defaultSignalProcess = (pid: number, signal: 0): void => {
  process.kill(pid, signal);
};

/** Includes hostname-resolved addresses absent from interfaces, such as Debian's 127.0.1.1 used by Firefox locks. */
const defaultLocalAddresses = async (): Promise<ReadonlySet<string>> => {
  const interfaces = Object.values(networkInterfaces())
    .flat()
    .flatMap((entry) => (entry ? [entry.address] : []));
  const resolved = await lookup(osHostname(), { all: true }).then(
    (entries) => entries.map((entry) => entry.address),
    () => [] as string[],
  );
  return new Set([...interfaces, ...resolved]);
};

const defaultOpenForWrite = async (path: string): Promise<void> => {
  const handle = await open(path, 'r+');
  await handle.close();
};

const parsePid = (text: string): number | undefined => {
  if (!/^\d+$/.test(text)) return undefined;
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

/** SingletonLock points at `<host>-<pid>`. */
const chromiumSingletonLockIsHeld = (target: string, currentHost: string, isProcessAlive: (pid: number) => boolean): boolean => {
  const separator = target.lastIndexOf('-');
  if (separator <= 0) return true;
  const pid = parsePid(target.slice(separator + 1));
  if (pid === undefined) return true;
  // Foreign-host PIDs may come from a shared home; never declare them stale here.
  if (target.slice(0, separator) !== currentHost) return true;
  return isProcessAlive(pid);
};

/** Firefox's `lock` symlink points at `<address>:+<pid>`. */
const firefoxSymlinkLockIsHeld = (
  target: string,
  localAddresses: ReadonlySet<string>,
  isProcessAlive: (pid: number) => boolean,
): boolean => {
  const separator = target.lastIndexOf(':');
  if (separator < 0) return true;
  // Only local owners' PIDs are meaningful.
  if (!localAddresses.has(target.slice(0, separator))) return true;
  // A `+` marks an fcntl-holding owner; the pid follows either way.
  const pid = parsePid(target.slice(separator + 1).replace(/^\+/, ''));
  if (pid === undefined) return true;
  return isProcessAlive(pid);
};

/** Windows leaves lock files after exit; only opening one for write reveals a live holder as EBUSY. */
const windowsLockIsHeld = (path: string, openForWrite: (path: string) => Promise<void>) =>
  Effect.promise(() =>
    openForWrite(path).then(
      () => false,
      // Permission failures do not prove a running browser owns the lock.
      (cause: unknown) => errorCode(cause) === 'EBUSY',
    ),
  );

/** Dock launches have a bare PATH; try the absolute interpreter before relying on shell discovery. */
const FCNTL_PROBE_INTERPRETERS = ['/usr/bin/python3', 'python3'] as const;

const FCNTL_PROBE_SCRIPT =
  'import fcntl,os,sys\n' +
  'fd=os.open(sys.argv[1],os.O_WRONLY)\n' +
  'try:\n' +
  '  fcntl.lockf(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n' +
  'except BlockingIOError:\n' +
  "  print('held')\n" +
  'else:\n' +
  "  print('free')";

/**
 * A missing or refusing interpreter (Apple's shim without developer tools) means the probe is
 * unavailable, so report "not held": "held" would block Firefox import forever, and the private
 * copy already copes with a live WAL.
 */
const defaultPosixLockIsHeld = Effect.fnUntraced(function* (path: string) {
  const spawner = yield* ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  for (const interpreter of FCNTL_PROBE_INTERPRETERS) {
    const verdict = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(interpreter, ['-c', FCNTL_PROBE_SCRIPT, path], { stdin: 'ignore', env: environment }),
        );
        const [stdout] = yield* Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], {
          concurrency: 'unbounded',
        });
        return stdout.trim();
      }),
    ).pipe(Effect.orElseSucceed(() => ''));
    if (verdict === 'held') return true;
    if (verdict === 'free') return false;
  }
  return false;
});

/** Windows Chromium locks cookie databases without sharing instead of creating a SingletonLock symlink. */
const windowsChromiumCookiesAreHeld = Effect.fnUntraced(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  openForWrite: (path: string) => Promise<void>,
) {
  const profiles = yield* listSourceProfiles(definition, context);
  const held = yield* Effect.forEach(profiles, (profile) =>
    findCookieDatabase(definition, context, profile.directory).pipe(
      Effect.flatMap((database) => (database === undefined ? Effect.succeed(false) : windowsLockIsHeld(database, openForWrite))),
    ),
  );
  return held.some(Boolean);
});

/** Firefox leaves regular lock files after exit; test the lock, not file existence. */
const firefoxProfileIsHeld = Effect.fnUntraced(function* (
  directory: string,
  context: BrowserCookieImportPathContext,
  localAddresses: ReadonlySet<string>,
  deps: {
    readonly isProcessAlive: (pid: number) => boolean;
    readonly openForWrite: (path: string) => Promise<void>;
    readonly posixLockIsHeld: (path: string) => Effect.Effect<boolean, never, ChildProcessSpawner>;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (context.platform === 'win32') return yield* windowsLockIsHeld(context.path.join(directory, 'parent.lock'), deps.openForWrite);
  const symlinkHeld = yield* fileSystem.readLink(context.path.join(directory, 'lock')).pipe(
    Effect.map((target) => firefoxSymlinkLockIsHeld(target, localAddresses, deps.isProcessAlive)),
    Effect.orElseSucceed(() => false),
  );
  if (symlinkHeld) return true;
  const parentLock = context.path.join(directory, '.parentlock');
  const present = yield* fileSystem.stat(parentLock).pipe(
    Effect.map((info) => info.type === 'File'),
    Effect.orElseSucceed(() => false),
  );
  if (!present) return false;
  return yield* deps.posixLockIsHeld(parentLock);
});

/** Whether the source browser is running (PRD D-5): a running browser blocks the import. Safari never blocks. */
export const isSourceRunning = Effect.fn('BrowserCookieImportSourceState.isSourceRunning')(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  deps: SourceStateDeps = {},
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | ChildProcessSpawner> {
  // Safari writes its jar atomically and needs no lock, even while running.
  if (definition.engine === 'safari') return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const root = definition.userDataDirectory(context);
  if (root === undefined) return false;
  const isProcessAlive = processIsAlive(deps.signalProcess ?? defaultSignalProcess);
  const openForWrite = deps.openForWrite ?? defaultOpenForWrite;
  if (definition.engine === 'chromium') {
    if (context.platform === 'win32') return yield* windowsChromiumCookiesAreHeld(definition, context, openForWrite);
    const currentHost = (deps.hostname ?? osHostname)();
    return yield* fileSystem.readLink(context.path.join(root, 'SingletonLock')).pipe(
      Effect.map((target) => chromiumSingletonLockIsHeld(target, currentHost, isProcessAlive)),
      Effect.catch((error) => Effect.succeed(error.reason._tag !== 'NotFound')),
    );
  }

  const profiles = yield* listSourceProfiles(definition, context);
  const localAddresses: ReadonlySet<string> =
    context.platform === 'win32' ? new Set() : yield* Effect.promise(deps.localAddresses ?? defaultLocalAddresses);
  const probes = { isProcessAlive, openForWrite, posixLockIsHeld: deps.posixLockIsHeld ?? defaultPosixLockIsHeld };
  const held = yield* Effect.forEach(profiles, (profile) =>
    firefoxProfileIsHeld(
      context.path.isAbsolute(profile.directory) ? profile.directory : context.path.join(root, profile.directory),
      context,
      localAddresses,
      probes,
    ),
  );
  return held.some(Boolean);
});

/** A source counts as installed when one of its profiles has a cookie database; installers create empty directories. */
export const isSourceInstalled = Effect.fn('BrowserCookieImportSourceState.isSourceInstalled')(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  const profiles = yield* listSourceProfiles(definition, context);
  const found = yield* Effect.forEach(profiles, (profile) =>
    findCookieDatabase(definition, context, profile.directory).pipe(Effect.map((database) => database !== undefined)),
  );
  return found.some(Boolean);
});

interface CachedCount {
  readonly mtimeMs: number;
  readonly size: number;
  readonly count: number;
}

/** One entry per database path, replaced when the file changes. */
const countCache = new Map<string, CachedCount>();

/** Forget cached counts (tests). */
export function clearCookieCountCache(): void {
  countCache.clear();
}

/** Default-container rows only (containers are a non-goal); CHIPS-partitioned rows are imported, so they count. */
const FIREFOX_COUNT_SQL =
  "select count(*) as count from moz_cookies where originAttributes = '' or (originAttributes like '^partitionKey=%' and originAttributes not like '%&%')";

const countRows = (file: string, engine: BrowserCookieImportSourceDefinition['engine']): number => {
  const database = openDatabase(file);
  try {
    // An empty, razed Chromium jar has no cookies table.
    if (engine === 'chromium') {
      const table = database.prepare("select 1 from sqlite_master where type = 'table' and name = 'cookies'").get();
      if (table === undefined) return 0;
    }
    const row = database.prepare(engine === 'firefox' ? FIREFOX_COUNT_SQL : 'select count(*) as count from cookies').get() as
      | { readonly count?: unknown }
      | undefined;
    if (typeof row?.count !== 'number') throw new Error('no count');
    return row.count;
  } finally {
    database.close();
  }
};

/**
 * The number of cookies in a profile, counted on a private copy, or null when it cannot be counted
 * (no database, a busy or unreadable file, not SQLite). Safari is counted by its reader instead.
 */
export const countProfileCookies = Effect.fn('BrowserCookieImportSourceState.countProfileCookies')(function* (
  definition: BrowserCookieImportSourceDefinition,
  context: BrowserCookieImportPathContext,
  directory: string,
  deps: Pick<SourceStateDeps, 'copyDatabase'> = {},
): Effect.fn.Return<number | null, never, FileSystem.FileSystem> {
  if (definition.engine === 'safari') return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const database = yield* findCookieDatabase(definition, context, directory);
  if (database === undefined) return null;
  const info = yield* fileSystem.stat(database).pipe(Effect.option);
  if (info._tag === 'None') return null;
  const mtimeMs = info.value.mtime._tag === 'Some' ? info.value.mtime.value.getTime() : 0;
  const size = Number(info.value.size);
  const cached = countCache.get(database);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.count;

  const copyDatabase = deps.copyDatabase ?? ((source: string) => copyCookieDatabase(source));
  const count = yield* Effect.acquireUseRelease(
    Effect.tryPromise(() => copyDatabase(database)),
    (copy) => Effect.try({ try: () => countRows(copy.path, definition.engine), catch: CookieDatabaseReadError.fromCause }),
    (copy) => Effect.promise(() => copy.dispose()),
  ).pipe(Effect.orElseSucceed(() => null));
  if (count !== null) countCache.set(database, { mtimeMs, size, count });
  return count;
});

/** Chrome 127+ on Windows: `Local State` holds an app-bound key, and no other process can decrypt its cookies. */
export const appBoundKeyPresent = Effect.fn('BrowserCookieImportSourceState.appBoundKeyPresent')(function* (
  localStatePath: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(localStatePath).pipe(
    Effect.flatMap((text) => Effect.try({ try: (): unknown => JSON.parse(text), catch: CookieDatabaseReadError.fromCause })),
    Effect.map((state) => {
      if (typeof state !== 'object' || state === null || !('os_crypt' in state)) return false;
      const osCrypt = state.os_crypt;
      return typeof osCrypt === 'object' && osCrypt !== null && 'app_bound_encrypted_key' in osCrypt
        ? typeof osCrypt.app_bound_encrypted_key === 'string'
        : false;
    }),
    Effect.orElseSucceed(() => false),
  );
});
