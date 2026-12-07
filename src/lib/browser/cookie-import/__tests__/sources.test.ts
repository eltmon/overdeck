// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/Sources.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: profile discovery and database resolution only (installed, running and
// count cases move to source-state.test.ts); the listing carries no counts, so fixture databases
// are plain files. The Windows, Comet, unlisted-directory and unsupported-platform cases are new.
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { assert, describe, it } from '@effect/vitest';
import { Effect, FileSystem, Path } from 'effect';

import * as HostProcess from '../../host-process.js';
import {
  BROWSER_COOKIE_IMPORT_SOURCES,
  findCookieImportSource,
  listSourceProfiles,
  parseFirefoxProfiles,
  resolveCookieDatabase,
  sourcePathContext,
} from '../sources.js';

const source = (id: string) => {
  const found = findCookieImportSource(id);
  if (!found) throw new Error(`no source ${id}`);
  return found;
};

const contextFor = (platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) =>
  sourcePathContext.pipe(
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(HostProcess.Platform, platform),
  );

const tempHome = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: 'pan-6045-sources-' });
});

const touch = Effect.fnUntraced(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
  yield* fileSystem.writeFileString(file, '');
});

describe('source catalog', () => {
  it('lists the twelve sources once each', () => {
    assert.deepEqual(
      BROWSER_COOKIE_IMPORT_SOURCES.map((definition) => definition.id),
      ['chrome', 'chromium', 'edge', 'brave', 'vivaldi', 'opera', 'arc', 'helium', 'comet', 'safari', 'firefox', 'zen'],
    );
  });

  it.effect('resolves the Windows Edge root under LOCALAPPDATA and Opera under APPDATA', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('win32', {
        USERPROFILE: '/users/a',
        LOCALAPPDATA: '/users/a/AppData/Local',
        APPDATA: '/users/a/AppData/Roaming',
      });
      assert.equal(source('edge').userDataDirectory(context), '/users/a/AppData/Local/Microsoft/Edge/User Data');
      assert.equal(source('opera').userDataDirectory(context), '/users/a/AppData/Roaming/Opera Software/Opera Stable');
      assert.equal(source('comet').userDataDirectory(context), '/users/a/AppData/Local/Perplexity/Comet/User Data');
      assert.include(source('chrome').platforms, 'win32');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('resolves the macOS Comet root', () =>
    Effect.gen(function* () {
      const context = yield* contextFor('darwin', { HOME: '/Users/a' });
      assert.equal(source('comet').userDataDirectory(context), '/Users/a/Library/Application Support/Comet');
      assert.notInclude(source('comet').platforms, 'linux');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});

describe('listSourceProfiles', () => {
  it.effect('lists the Chromium profiles Local State names on Linux', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* tempHome();
      const context = yield* contextFor('linux', { HOME: home });
      const root = context.path.join(home, '.config', 'google-chrome');
      yield* fileSystem.makeDirectory(root, { recursive: true });
      yield* fileSystem.writeFileString(
        context.path.join(root, 'Local State'),
        JSON.stringify({ profile: { info_cache: { Default: { name: 'Personal' }, 'Profile 1': { name: 'Work' }, '../x': { name: 'Evil' } } } }),
      );
      assert.deepEqual(yield* listSourceProfiles(source('chrome'), context), [
        { directory: 'Default', name: 'Personal' },
        { directory: 'Profile 1', name: 'Work' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );

  it.effect('lists Firefox profiles with relative and absolute paths, ignoring Install sections', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* tempHome();
      const context = yield* contextFor('linux', { HOME: home });
      const root = context.path.join(home, '.mozilla', 'firefox');
      const absolute = context.path.join(home, 'elsewhere', 'custom.profile');
      yield* touch(context.path.join(root, 'abcd.default-release', 'cookies.sqlite'));
      yield* touch(context.path.join(absolute, 'cookies.sqlite'));
      yield* fileSystem.writeFileString(
        context.path.join(root, 'profiles.ini'),
        [
          '[Install4F96D1932A9F858E]',
          'Default=abcd.default-release',
          '[Profile0]',
          'Name=default-release',
          'IsRelative=1',
          'Path=abcd.default-release',
          '[Profile1]',
          'Name=Custom',
          'IsRelative=0',
          `Path=${absolute}`,
          '[General]',
          'Version=2',
        ].join('\n'),
      );
      assert.deepEqual(yield* listSourceProfiles(source('firefox'), context), [
        { directory: 'abcd.default-release', name: 'default-release' },
        { directory: absolute, name: 'Custom' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );

  it.effect('also searches the snap Firefox root, returning its profiles as absolute paths', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* tempHome();
      const context = yield* contextFor('linux', { HOME: home });
      const root = context.path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox');
      yield* touch(context.path.join(root, 'snap.default', 'cookies.sqlite'));
      yield* fileSystem.writeFileString(context.path.join(root, 'profiles.ini'), '[Profile0]\nName=Snap\nPath=snap.default\n');
      assert.deepEqual(yield* listSourceProfiles(source('firefox'), context), [
        { directory: context.path.join(root, 'snap.default'), name: 'Snap' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );

  it.effect('returns nothing for a source that does not run on the platform', () =>
    Effect.gen(function* () {
      const home = yield* tempHome();
      const context = yield* contextFor('linux', { HOME: home });
      assert.notInclude(source('arc').platforms, 'linux');
      assert.deepEqual(yield* listSourceProfiles(source('arc'), context), []);
      assert.deepEqual(yield* listSourceProfiles(source('safari'), context), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );
});

describe('resolveCookieDatabase', () => {
  it.effect('prefers Network/Cookies and refuses a directory the listing does not return', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* tempHome();
      const context = yield* contextFor('linux', { HOME: home });
      const root = context.path.join(home, '.config', 'google-chrome');
      yield* touch(context.path.join(root, 'Default', 'Network', 'Cookies'));
      yield* touch(context.path.join(root, 'Default', 'Cookies'));
      yield* touch(context.path.join(root, 'Hidden', 'Cookies'));
      yield* fileSystem.writeFileString(
        context.path.join(root, 'Local State'),
        JSON.stringify({ profile: { info_cache: { Default: { name: 'Personal' } } } }),
      );
      assert.equal(
        yield* resolveCookieDatabase(source('chrome'), context, 'Default'),
        context.path.join(root, 'Default', 'Network', 'Cookies'),
      );
      for (const directory of ['Hidden', '../google-chrome/Default', context.path.join(root, 'Default')]) {
        const error = yield* Effect.flip(resolveCookieDatabase(source('chrome'), context, directory));
        assert.equal(error._tag, 'UnknownSourceProfileError');
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );
});

describe('parseFirefoxProfiles', () => {
  it.effect('drops a relative path that escapes the root', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.deepEqual(parseFirefoxProfiles('[Profile0]\nName=Bad\nPath=../../etc\n', path, '/home/a/.mozilla/firefox'), []);
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});
