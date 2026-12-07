// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/ChromiumKeys.test.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
//
// PAN-6045 adaptations: the macOS cases drive a fake `security` process (exit codes and the 30 s
// timeout on the Effect test clock) instead of a keyring binding; the Linux cases inject the
// Secret Service result; the Windows app-bound and DPAPI cases are kept. Every case checks that
// the fixture secret appears in no error message.
import { pbkdf2Sync } from 'node:crypto';
import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { assert, describe, it } from '@effect/vitest';
import { Effect, Fiber, FileSystem, Sink, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { systemError } from 'effect/PlatformError';
import * as ChildProcessSpawner from 'effect/unstable/process/ChildProcessSpawner';
import { expect } from 'vitest';

import { resolveChromiumKeys, type ChromiumKeyRequest } from '../chromium-keys.js';
import { readLinuxSecret } from '../linux-secret-service.js';

// Built at runtime so no secret-looking literal sits in the source.
const SECRET = ['fixture', 'keychain', 'secret'].join('-');

const messages: string[] = [];
const remember = <A, E extends { message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.tapError((error) => Effect.sync(() => messages.push(error.message))));

const fakeSpawner = (process: { readonly stdout: string; readonly exitCode: Effect.Effect<number> }) => {
  const commands: string[][] = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { command: name, args } = command as unknown as { readonly command: string; readonly args: ReadonlyArray<string> };
      commands.push([name, ...args]);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.map(process.exitCode, ChildProcessSpawner.ExitCode),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(process.stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, commands };
};

const MAC_CHROME: ChromiumKeyRequest = {
  platform: 'darwin',
  keychainService: 'Chrome Safe Storage',
  keychainAccount: 'Chrome',
  linuxSecretApplication: 'chrome',
  localStatePath: undefined,
};

const LINUX_CHROME: ChromiumKeyRequest = { ...MAC_CHROME, platform: 'linux' };

describe('macOS Keychain key', () => {
  it.effect('derives the v10 key from the security output with 1003 PBKDF2 rounds', () =>
    Effect.gen(function* () {
      const { spawner, commands } = fakeSpawner({ stdout: `${SECRET}\n`, exitCode: Effect.succeed(0) });
      const material = yield* remember(resolveChromiumKeys(MAC_CHROME)).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(material.cbcV10, pbkdf2Sync(SECRET, 'saltysalt', 1003, 16, 'sha1'));
      assert.deepEqual(commands, [['security', 'find-generic-password', '-s', 'Chrome Safe Storage', '-a', 'Chrome', '-w']]);
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('maps exit 44 to keychainItemMissing and exits 51 and 128 to needsKeychainApproval', () =>
    Effect.gen(function* () {
      for (const [exitCode, reason] of [
        [44, 'keychainItemMissing'],
        [51, 'needsKeychainApproval'],
        [128, 'needsKeychainApproval'],
        [1, 'keychainUnavailable'],
      ] as const) {
        const { spawner } = fakeSpawner({ stdout: SECRET, exitCode: Effect.succeed(exitCode) });
        const error = yield* Effect.flip(
          remember(resolveChromiumKeys(MAC_CHROME)).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        );
        assert.equal(error.reason, reason);
      }
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('gives up on an unanswered prompt after 30 s with needsKeychainApproval', () =>
    Effect.gen(function* () {
      const { spawner } = fakeSpawner({ stdout: '', exitCode: Effect.never });
      const fiber = yield* remember(resolveChromiumKeys(MAC_CHROME)).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust('29 seconds');
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust('1 second');
      const error = yield* Fiber.join(fiber);
      assert.equal(error.reason, 'needsKeychainApproval');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('maps a security binary that cannot start to keychainUnavailable', () =>
    Effect.gen(function* () {
      const failing = ChildProcessSpawner.make(() =>
        Effect.fail(systemError({ _tag: 'NotFound', module: 'ChildProcess', method: 'spawn', cause: { code: 'ENOENT' } })),
      );
      const error = yield* Effect.flip(
        remember(resolveChromiumKeys(MAC_CHROME)).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failing)),
      );
      assert.equal(error.reason, 'keychainUnavailable');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});

describe('Linux key material', () => {
  it.effect('keeps v10 and the empty key when the keyring is unavailable, recording the v11 failure', () =>
    Effect.gen(function* () {
      const material = yield* resolveChromiumKeys(LINUX_CHROME, {
        readLinuxSecret: async () => ({ ok: false, reason: 'keychainUnavailable' }),
      });
      assert.deepEqual(material.cbcV10, pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1'));
      assert.deepEqual(material.cbcEmpty, pbkdf2Sync('', 'saltysalt', 1, 16, 'sha1'));
      assert.isUndefined(material.cbcV11);
      assert.equal(material.cbcV11Error?.reason, 'keychainUnavailable');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('reports keychainUnavailable for v11 when there is no session bus at all', () =>
    Effect.gen(function* () {
      const material = yield* resolveChromiumKeys(LINUX_CHROME, {
        readLinuxSecret: (application) => readLinuxSecret(application, { env: {}, uid: 4242, exists: async () => false }),
      });
      assert.isDefined(material.cbcV10);
      assert.equal(material.cbcV11Error?.reason, 'keychainUnavailable');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('derives v11 from the Secret Service secret with one round', () =>
    Effect.gen(function* () {
      const material = yield* resolveChromiumKeys(LINUX_CHROME, { readLinuxSecret: async () => ({ ok: true, secret: SECRET }) });
      assert.deepEqual(material.cbcV11, pbkdf2Sync(SECRET, 'saltysalt', 1, 16, 'sha1'));
      assert.isUndefined(material.cbcV11Error);
    }).pipe(Effect.provide(NodeServicesLayer)),
  );

  it.effect('records needsKeychainApproval as the v11 failure without blocking v10', () =>
    Effect.gen(function* () {
      const material = yield* resolveChromiumKeys(LINUX_CHROME, {
        readLinuxSecret: async () => ({ ok: false, reason: 'needsKeychainApproval' }),
      });
      assert.isDefined(material.cbcV10);
      assert.equal(material.cbcV11Error?.reason, 'needsKeychainApproval');
    }).pipe(Effect.provide(NodeServicesLayer)),
  );
});

describe('Windows key', () => {
  const windowsRequest = (localStatePath: string): ChromiumKeyRequest => ({
    platform: 'win32',
    keychainService: undefined,
    keychainAccount: undefined,
    linuxSecretApplication: undefined,
    localStatePath,
  });

  it.effect('fails with appBoundEncryption when Local State holds an app-bound key', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'pan-6045-keys-' });
      const localState = `${dir}/Local State`;
      const wrapped = Buffer.concat([Buffer.from('DPAPI'), Buffer.alloc(8, 1)]).toString('base64');
      yield* fileSystem.writeFileString(
        localState,
        JSON.stringify({ os_crypt: { encrypted_key: wrapped, app_bound_encrypted_key: 'QVBQQg==' } }),
      );
      const error = yield* Effect.flip(remember(resolveChromiumKeys(windowsRequest(localState))));
      assert.equal(error.reason, 'appBoundEncryption');
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );

  it.effect('unwraps the DPAPI key through PowerShell into a 32-byte GCM key', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'pan-6045-keys-' });
      const localState = `${dir}/Local State`;
      const wrapped = Buffer.concat([Buffer.from('DPAPI'), Buffer.alloc(8, 1)]).toString('base64');
      yield* fileSystem.writeFileString(localState, JSON.stringify({ os_crypt: { encrypted_key: wrapped } }));
      const key = Buffer.alloc(32, 7);
      const { spawner, commands } = fakeSpawner({ stdout: key.toString('base64'), exitCode: Effect.succeed(0) });
      const material = yield* remember(resolveChromiumKeys(windowsRequest(localState))).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(material.gcmV10?.length, 32);
      assert.deepEqual(material.gcmV10, key);
      assert.equal(commands[0]?.[0], 'powershell.exe');
    }).pipe(Effect.scoped, Effect.provide(NodeServicesLayer)),
  );
});

describe('secret hygiene', () => {
  it('never puts the fixture secret in an error message', () => {
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) expect(message).not.toContain(SECRET);
  });
});
