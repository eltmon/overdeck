// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/BrowserImport/ChromiumKeys.ts @ ea391565b00af800863f97d5ff8feb7e79215aff
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/cookies/sources/browser-cookie-key.ts @ 6d07da27398c72f494245f6acc335f596c0feaf9
//
// PAN-6045 adaptations (PRD §5.5, D-3, D-4, D-6): t3code's key material, derivation and Windows
// DPAPI unwrap are kept. Its two secret readers are replaced: macOS runs Orca's
// `security find-generic-password -s <service> -a <account> -w` (no native binding) with a 30 s
// timeout and maps its exit codes (D-4); Linux reads the Secret Service over D-Bus
// (`linux-secret-service.ts`, D-3) instead of a compiled helper. Every Linux keyring failure,
// approval included, becomes `cbcV11Error` so `v10` cookies still import; the reader decides
// whether the failure blocks. A Windows `Local State` with an app-bound key fails with
// `appBoundEncryption`, and `resolveChromiumKeys` reads the Windows key itself. Errors carry a
// reason only, never a secret, key bytes or process output.
import { pbkdf2Sync } from 'node:crypto';
import { Duration, Effect, Encoding, FileSystem, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/unstable/process';
import { ChildProcessSpawner } from 'effect/unstable/process/ChildProcessSpawner';

import * as HostProcess from '../host-process.js';
import { readLinuxSecret, type LinuxSecretResult } from './linux-secret-service.js';

const KEY_SALT = 'saltysalt';
const KEY_LENGTH = 16;
const MAC_KEY_ITERATIONS = 1003;
const LINUX_KEY_ITERATIONS = 1;
/** Chromium's documented fallback passphrase when no Linux keyring is present. */
const LINUX_FALLBACK_PASSPHRASE = 'peanuts';
/** How long `security` may wait on a Keychain prompt (D-4). */
export const KEYCHAIN_TIMEOUT = Duration.seconds(30);

export const ChromiumKeyFailure = Schema.Literals([
  'needsKeychainApproval',
  'keychainItemMissing',
  'keychainUnavailable',
  'appBoundEncryption',
  'unsupportedPlatform',
  'readFailed',
]);
export type ChromiumKeyFailure = typeof ChromiumKeyFailure.Type;

export class ChromiumKeyError extends Schema.TaggedErrorClass<ChromiumKeyError>()('ChromiumKeyError', {
  reason: ChromiumKeyFailure,
}) {
  override get message(): string {
    return `Could not obtain the Chromium cookie key: ${this.reason}.`;
  }
}

export interface ChromiumKeyMaterial {
  readonly cbcV10?: Buffer;
  readonly cbcV11?: Buffer;
  readonly cbcV11Error?: ChromiumKeyError;
  /** Linux clients can encrypt with an empty passphrase; retry it on failure (crbug.com/1195256). */
  readonly cbcEmpty?: Buffer;
  readonly gcmV10?: Buffer;
}

export const deriveChromiumKey = (passphrase: string, iterations: number): Buffer =>
  pbkdf2Sync(passphrase, KEY_SALT, iterations, KEY_LENGTH, 'sha1');

/** `security` exit codes (D-4): 44 = item not found; 51 and 128 = the user denied or cancelled. */
const keychainFailureForExit = (exitCode: number): ChromiumKeyFailure => {
  if (exitCode === 44) return 'keychainItemMissing';
  if (exitCode === 51 || exitCode === 128) return 'needsKeychainApproval';
  return 'keychainUnavailable';
};

/** Reads a macOS Keychain password with `security`; a prompt left unanswered for 30 s is `needsKeychainApproval`. */
export const readKeychainSecret = Effect.fn('ChromiumKeys.readKeychainSecret')(function* (service: string, account: string) {
  const read = Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const environment = yield* HostProcess.Environment;
      const handle = yield* spawner
        .spawn(
          ChildProcess.make('security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
            stdin: 'ignore',
            env: environment,
          }),
        )
        // A missing `security` binary (ENOENT) or any spawn failure.
        .pipe(Effect.mapError(() => new ChromiumKeyError({ reason: 'keychainUnavailable' })));
      const [stdout, , exitCode] = yield* Effect.all(
        [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.stderr.pipe(Stream.runDrain), handle.exitCode],
        { concurrency: 'unbounded' },
      ).pipe(Effect.mapError(() => new ChromiumKeyError({ reason: 'keychainUnavailable' })));
      if (Number(exitCode) !== 0) return yield* new ChromiumKeyError({ reason: keychainFailureForExit(Number(exitCode)) });
      const secret = stdout.replace(/\r?\n$/, '');
      if (secret === '') return yield* new ChromiumKeyError({ reason: 'keychainItemMissing' });
      return secret;
    }),
  );
  return yield* read.pipe(
    Effect.timeoutOrElse({
      duration: KEYCHAIN_TIMEOUT,
      orElse: () => Effect.fail(new ChromiumKeyError({ reason: 'needsKeychainApproval' })),
    }),
  );
});

const WindowsLocalState = Schema.Struct({
  os_crypt: Schema.Struct({
    encrypted_key: Schema.String,
    app_bound_encrypted_key: Schema.optional(Schema.String),
  }),
});
const decodeWindowsLocalState = Schema.decodeUnknownEffect(Schema.fromJsonString(WindowsLocalState));
const DPAPI_PREFIX = Buffer.from('DPAPI');
const WINDOWS_KEY_LENGTH = 32;
const WINDOWS_DPAPI_SCRIPT =
  'Add-Type -AssemblyName System.Security;' +
  '$value=[Console]::In.ReadToEnd();' +
  '$encrypted=[Convert]::FromBase64String($value);' +
  '$plain=[Security.Cryptography.ProtectedData]::Unprotect($encrypted,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);' +
  '[Console]::Out.Write([Convert]::ToBase64String($plain))';

const readFailed = () => new ChromiumKeyError({ reason: 'readFailed' });

/** The DPAPI-wrapped key in a Windows `Local State`; an app-bound key fails with `appBoundEncryption`. */
export const decodeWindowsWrappedKey = Effect.fn('ChromiumKeys.decodeWindowsWrappedKey')(function* (contents: string) {
  const state = yield* decodeWindowsLocalState(contents).pipe(Effect.mapError(readFailed));
  if (state.os_crypt.app_bound_encrypted_key !== undefined) {
    return yield* new ChromiumKeyError({ reason: 'appBoundEncryption' });
  }
  const wrapped = yield* Effect.fromResult(Encoding.decodeBase64(state.os_crypt.encrypted_key)).pipe(Effect.mapError(readFailed));
  const wrappedBuffer = Buffer.from(wrapped);
  if (!wrappedBuffer.subarray(0, DPAPI_PREFIX.length).equals(DPAPI_PREFIX)) return yield* readFailed();
  return wrappedBuffer.subarray(DPAPI_PREFIX.length);
});

export const unwrapWindowsDpapiKey = Effect.fn('ChromiumKeys.unwrapWindowsDpapiKey')(function* (wrapped: Buffer) {
  const environment = yield* HostProcess.Environment;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const windowsRoot = environment.SystemRoot ?? environment.WINDIR;
      const powershell = windowsRoot ? `${windowsRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(
            powershell,
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_DPAPI_SCRIPT],
            { env: environment, stdin: Stream.encodeText(Stream.make(wrapped.toString('base64'))) },
          ),
        )
        .pipe(Effect.mapError(() => new ChromiumKeyError({ reason: 'keychainUnavailable' })));
      const [plainEncoded, , exitCode] = yield* Effect.all(
        [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.stderr.pipe(Stream.runDrain), handle.exitCode],
        { concurrency: 'unbounded' },
      ).pipe(Effect.mapError(readFailed));
      if (Number(exitCode) !== 0) return yield* readFailed();
      const plain = yield* Effect.fromResult(Encoding.decodeBase64(plainEncoded.trim())).pipe(Effect.mapError(readFailed));
      if (plain.length !== WINDOWS_KEY_LENGTH) return yield* readFailed();
      return Buffer.from(plain);
    }),
  );
});

export const readWindowsKey = Effect.fn('ChromiumKeys.readWindowsKey')(function* (localStatePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem.readFileString(localStatePath).pipe(Effect.mapError(readFailed));
  return yield* unwrapWindowsDpapiKey(yield* decodeWindowsWrappedKey(contents));
});

export interface ChromiumKeyRequest {
  readonly platform: NodeJS.Platform;
  readonly keychainService: string | undefined;
  readonly keychainAccount: string | undefined;
  readonly linuxSecretApplication: string | undefined;
  /** The source's `Local State` (Windows key). */
  readonly localStatePath: string | undefined;
}

export interface ChromiumKeyDeps {
  readonly readLinuxSecret?: (application: string) => Promise<LinuxSecretResult>;
}

export const resolveChromiumKeys = Effect.fn('ChromiumKeys.resolveChromiumKeys')(function* (
  request: ChromiumKeyRequest,
  deps: ChromiumKeyDeps = {},
): Effect.fn.Return<ChromiumKeyMaterial, ChromiumKeyError, ChildProcessSpawner | FileSystem.FileSystem> {
  if (request.platform === 'darwin') {
    if (!request.keychainService || !request.keychainAccount) {
      return yield* new ChromiumKeyError({ reason: 'unsupportedPlatform' });
    }
    const secret = yield* readKeychainSecret(request.keychainService, request.keychainAccount);
    return { cbcV10: deriveChromiumKey(secret, MAC_KEY_ITERATIONS) };
  }

  if (request.platform === 'linux') {
    // v10 always uses the fallback passphrase; a keyring secret additionally unlocks v11.
    const application = request.linuxSecretApplication;
    const keyring: LinuxSecretResult | undefined = application
      ? yield* Effect.promise(() => (deps.readLinuxSecret ?? readLinuxSecret)(application))
      : undefined;
    return {
      cbcV10: deriveChromiumKey(LINUX_FALLBACK_PASSPHRASE, LINUX_KEY_ITERATIONS),
      ...(keyring === undefined
        ? {}
        : keyring.ok
          ? { cbcV11: deriveChromiumKey(keyring.secret, LINUX_KEY_ITERATIONS) }
          : { cbcV11Error: new ChromiumKeyError({ reason: keyring.reason }) }),
      cbcEmpty: deriveChromiumKey('', LINUX_KEY_ITERATIONS),
    };
  }

  if (request.platform === 'win32') {
    if (!request.localStatePath) return yield* new ChromiumKeyError({ reason: 'unsupportedPlatform' });
    return { gcmV10: yield* readWindowsKey(request.localStatePath) };
  }

  return yield* new ChromiumKeyError({ reason: 'unsupportedPlatform' });
});
