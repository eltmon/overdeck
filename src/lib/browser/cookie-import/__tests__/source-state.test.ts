// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/Sources.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: the installed, running and count cases of the upstream test, with injected
// hostname, signal, Windows open and copy deps instead of HostProcess references; the count runs on
// a private copy and is cached. The app-bound and untouched-Safari cases are new.
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { assert, describe, it } from '@effect/vitest';
import { Effect, FileSystem, Path } from 'effect';
import { afterEach, beforeEach, expect, vi } from 'vitest';

import { openDatabase } from '../../../database/driver.js';
import * as HostProcess from '../../host-process.js';
import { copyCookieDatabase } from '../cookie-database.js';
import {
  appBoundKeyPresent,
  clearCookieCountCache,
  countProfileCookies,
  isSourceInstalled,
  isSourceRunning,
} from '../source-state.js';
import { findCookieImportSource, sourcePathContext } from '../sources.js';

const source = (id: string) => {
  const found = findCookieImportSource(id);
  if (!found) throw new Error(`no source ${id}`);
  return found;
};

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6045-source-state-'));
  clearCookieCountCache();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const contextFor = (platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) =>
  sourcePathContext.pipe(
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, platform),
  );

const errno = (code: string) => Object.assign(new Error(code), { code });

const writeCookies = (file: string, rows: number) => {
  const database = openDatabase(file);
  database.exec('create table cookies (host_key text, name text)');
  const insert = database.prepare('insert into cookies (host_key, name) values (?, ?)');
  for (let index = 0; index < rows; index += 1) insert.run('example.test', `c${index}`);
  database.close();
};

const chromeProfile = Effect.fnUntraced(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(root, 'Default', 'Network'), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(root, 'Local State'),
    JSON.stringify({ profile: { info_cache: { Default: { name: 'Personal' } } } }),
  );
  return path.join(root, 'Default', 'Network', 'Cookies');
});

describe('isSourceRunning', () => {
  it.effect('reads the Chromium SingletonLock owner: live local pid, stale local pid, foreign host', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const context = yield* contextFor('linux', { HOME: home });
      const root = join(home, '.config', 'google-chrome');
      yield* chromeProfile(root);
      const lock = join(root, 'SingletonLock');
      const signalProcess = (pid: number) => {
        if (pid === 4242) throw errno('ESRCH');
      };
      const deps = { hostname: () => 'thishost', signalProcess };

      assert.isFalse(yield* isSourceRunning(source('chrome'), context, deps));
      yield* fileSystem.symlink('thishost-1717', lock);
      assert.isTrue(yield* isSourceRunning(source('chrome'), context, deps));
      yield* fileSystem.remove(lock);
      yield* fileSystem.symlink('thishost-4242', lock);
      assert.isFalse(yield* isSourceRunning(source('chrome'), context, deps));
      yield* fileSystem.remove(lock);
      yield* fileSystem.symlink('otherhost-1', lock);
      assert.isTrue(yield* isSourceRunning(source('chrome'), context, deps));
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('treats an EPERM signal as a live browser', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const context = yield* contextFor('linux', { HOME: home });
      const root = join(home, '.config', 'google-chrome');
      yield* chromeProfile(root);
      yield* fileSystem.symlink('thishost-1', join(root, 'SingletonLock'));
      const signalProcess = () => {
        throw errno('EPERM');
      };
      assert.isTrue(yield* isSourceRunning(source('chrome'), context, { hostname: () => 'thishost', signalProcess }));
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('reads a Firefox lock symlink owned by a local address', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const context = yield* contextFor('linux', { HOME: home });
      const root = join(home, '.mozilla', 'firefox');
      const profile = join(root, 'abcd.default');
      yield* fileSystem.makeDirectory(profile, { recursive: true });
      yield* fileSystem.writeFileString(join(profile, 'cookies.sqlite'), '');
      yield* fileSystem.writeFileString(join(root, 'profiles.ini'), '[Profile0]\nName=default\nPath=abcd.default\n');
      yield* fileSystem.symlink('127.0.1.1:+77', join(profile, 'lock'));
      const deps = {
        localAddresses: async () => new Set(['127.0.1.1']),
        signalProcess: (pid: number) => {
          if (pid !== 77) throw errno('ESRCH');
        },
      };
      assert.isTrue(yield* isSourceRunning(source('firefox'), context, deps));
      const stale = { ...deps, signalProcess: () => { throw errno('ESRCH'); } };
      assert.isFalse(yield* isSourceRunning(source('firefox'), context, stale));
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('reports a Windows Chromium source as running when its cookie database is busy', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('win32', { USERPROFILE: home, LOCALAPPDATA: join(home, 'Local') });
      const database = yield* chromeProfile(join(home, 'Local', 'Google', 'Chrome', 'User Data'));
      yield* Effect.sync(() => writeCookies(database, 1));
      const opened: string[] = [];
      const busy = async (path: string) => {
        opened.push(path);
        throw errno('EBUSY');
      };
      assert.isTrue(yield* isSourceRunning(source('chrome'), context, { openForWrite: busy }));
      assert.deepEqual(opened, [database]);
      const denied = async () => {
        throw errno('EPERM');
      };
      assert.isFalse(yield* isSourceRunning(source('chrome'), context, { openForWrite: denied }));
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('never reports Safari as running and never touches the filesystem for it', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('darwin', { HOME: home }).pipe(Effect.provide(NodeServicesLayer));
      const touched: string[] = [];
      const untouchable = new Proxy({} as FileSystem.FileSystem, {
        get: (_target, property) => {
          touched.push(String(property));
          return () => Effect.die('touched');
        },
      });
      const running = yield* isSourceRunning(source('safari'), context).pipe(
        Effect.provideService(FileSystem.FileSystem, untouchable),
        Effect.provide(NodeServicesLayer),
      );
      assert.isFalse(running);
      assert.deepEqual(touched, []);
    }),
  );
});

describe('isSourceInstalled', () => {
  it.effect('needs a cookie database, not only the user-data directory', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('linux', { HOME: home });
      const database = yield* chromeProfile(join(home, '.config', 'google-chrome'));
      assert.isFalse(yield* isSourceInstalled(source('chrome'), context));
      yield* Effect.sync(() => writeCookies(database, 1));
      assert.isTrue(yield* isSourceInstalled(source('chrome'), context));
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});

describe('countProfileCookies', () => {
  it.effect('counts on a private copy, caches by mtime and size, and answers null for a file that is not SQLite', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('linux', { HOME: home });
      const root = join(home, '.config', 'google-chrome');
      const database = yield* chromeProfile(root);
      yield* Effect.sync(() => writeCookies(database, 3));
      const tempRoot = join(home, 'import-tmp');
      const copyDatabase = vi.fn((file: string) => copyCookieDatabase(file, { tempRoot }));
      const before = yield* Effect.promise(() => readdir(join(root, 'Default', 'Network')));

      expect(yield* countProfileCookies(source('chrome'), context, 'Default', { copyDatabase })).toBe(3);
      expect(yield* Effect.promise(() => readdir(join(root, 'Default', 'Network')))).toEqual(before);
      expect(yield* Effect.promise(() => readdir(tempRoot))).toEqual([]);
      expect(yield* countProfileCookies(source('chrome'), context, 'Default', { copyDatabase })).toBe(3);
      expect(copyDatabase).toHaveBeenCalledTimes(1);

      yield* Effect.promise(() => writeFile(database, 'not a database, but long enough to change size'));
      expect(yield* countProfileCookies(source('chrome'), context, 'Default', { copyDatabase })).toBeNull();
      expect(copyDatabase).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('answers null when the copy fails as busy', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('linux', { HOME: home });
      const database = yield* chromeProfile(join(home, '.config', 'google-chrome'));
      yield* Effect.sync(() => writeCookies(database, 2));
      const copyDatabase = async () => {
        throw errno('EBUSY');
      };
      expect(yield* countProfileCookies(source('chrome'), context, 'Default', { copyDatabase })).toBeNull();
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});

describe('appBoundKeyPresent', () => {
  it.effect('is true only when Local State holds os_crypt.app_bound_encrypted_key', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bound = join(home, 'bound');
      const plain = join(home, 'plain');
      yield* fileSystem.writeFileString(bound, JSON.stringify({ os_crypt: { encrypted_key: 'a', app_bound_encrypted_key: 'b' } }));
      yield* fileSystem.writeFileString(plain, JSON.stringify({ os_crypt: { encrypted_key: 'a' } }));
      yield* fileSystem.writeFileString(join(home, 'broken'), '{');
      assert.isTrue(yield* appBoundKeyPresent(bound));
      assert.isFalse(yield* appBoundKeyPresent(plain));
      assert.isFalse(yield* appBoundKeyPresent(join(home, 'broken')));
      assert.isFalse(yield* appBoundKeyPresent(join(home, 'missing')));
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});
