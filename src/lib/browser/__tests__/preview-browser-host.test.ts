// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PreviewBrowserHost.test.ts @ c60c07ab2a1
import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem, Sink, Stream } from 'effect';
import * as ChildProcessSpawner from 'effect/unstable/process/ChildProcessSpawner';
import * as PlatformError from 'effect/PlatformError';

import * as HostProcess from '../host-process.js';
import * as PreviewBrowserHost from '../preview-browser-host.js';

// What `ldd` printed for the pinned headless shell in a bare debian:trixie-slim container.
const LDD_IN_BARE_DEBIAN = `\tlinux-vdso.so.1 (0x00007ffd2d1f8000)
\tlibdl.so.2 => /lib/x86_64-linux-gnu/libdl.so.2 (0x00007f0c1b6a1000)
\tlibglib-2.0.so.0 => not found
\tlibnss3.so => not found
\tlibX11.so.6 => not found
\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f0c1b4c0000)
`;

const LOADER_ERROR =
  'chrome: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file: No such file or directory';

const hostReporting = (output: { readonly version: string; readonly ldd: string }) => {
  const commands: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { command: name, args } = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      commands.push([name, ...args].join(' '));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(name === 'ldd' ? output.ldd : output.version)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, commands };
};

const diagnose = (input: {
  platform: NodeJS.Platform;
  output: string;
  ldd: string;
  version?: string;
  uid?: number;
}) => {
  const { spawner, commands } = hostReporting({
    ldd: input.ldd,
    version: input.version ?? LOADER_ERROR,
  });
  return PreviewBrowserHost.diagnoseLaunchFailure({
    executable: '/home/me/.cache/ms-playwright/chromium-1243/chrome-linux/chrome',
    output: input.output,
    setupCommand: 'sudo pan browser setup',
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Platform, input.platform),
    Effect.provideService(HostProcess.UserId, input.uid ?? 1000),
    Effect.map((error) => ({ error, commands })),
  );
};

describe('diagnoseLaunchFailure', () => {
  it.effect('explains how to restart a root server without Chrome\'s sandbox', () =>
    Effect.gen(function* () {
      const { error, commands } = yield* diagnose({
        platform: 'linux',
        uid: 0,
        output: PreviewBrowserHost.NO_SANDBOX_SIGNATURE,
        ldd: '',
      });
      expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserRootError);
      expect(error?.message).toContain("Overdeck's server is running as root");
      expect(error?.message).toContain('browser.sandbox: false');
      expect(error?.message).toContain("this disables Chrome's sandbox");
      expect(commands).toEqual([]);
    }),
  );

  it.effect('reports the root error when Chromium names root itself', () =>
    Effect.gen(function* () {
      const { error } = yield* diagnose({
        platform: 'linux',
        output: 'Running as root without --no-sandbox is not supported.',
        ldd: '',
      });
      expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserRootError);
    }),
  );

  it.effect('keeps host setup guidance for a nonroot sandbox failure', () =>
    Effect.gen(function* () {
      const { error } = yield* diagnose({
        platform: 'linux',
        output: PreviewBrowserHost.NO_SANDBOX_SIGNATURE,
        ldd: '',
      });
      expect(error).toBeInstanceOf(PreviewBrowserHost.PreviewBrowserSandboxError);
      expect(error?.message).toContain('Run `sudo pan browser setup` on the host');
    }),
  );

  it.effect('names every library the loader cannot find', () =>
    Effect.gen(function* () {
      const { error } = yield* diagnose({
        platform: 'linux',
        output: 'error while loading shared libraries: libglib-2.0.so.0',
        ldd: LDD_IN_BARE_DEBIAN,
      });
      expect(error).toMatchObject({
        _tag: 'PreviewBrowserLibrariesError',
        libraries: ['libglib-2.0.so.0', 'libnss3.so', 'libX11.so.6'],
      });
      expect(error?.message).toContain('Run `sudo pan browser setup` on the host');
    }),
  );

  it.effect('trusts the browser\'s own start over ldd', () =>
    Effect.gen(function* () {
      // NixOS: ldd lists libraries that nix-ld still provides to the real loader.
      const { error } = yield* diagnose({
        platform: 'linux',
        output: 'crashed',
        ldd: LDD_IN_BARE_DEBIAN,
        version: 'Chromium 149.0.7832.0\n',
      });
      expect(error).toBeUndefined();
    }),
  );

  it.effect('skips the library check off Linux', () =>
    Effect.gen(function* () {
      const { error, commands } = yield* diagnose({ platform: 'darwin', output: 'crashed', ldd: LDD_IN_BARE_DEBIAN });
      expect(error).toBeUndefined();
      expect(commands).toEqual([]);
    }),
  );
});

const notFound = (path: string) =>
  Effect.fail(
    PlatformError.systemError({ _tag: 'NotFound', module: 'FileSystem', method: 'readFileString', pathOrDescriptor: path }),
  );

const withFiles = (platform: NodeJS.Platform, files: Readonly<Record<string, string>>) => <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  effect.pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: (path) => (path in files ? Effect.succeed(files[path]!) : notFound(path)),
        exists: (path) => Effect.succeed(path in files),
      }),
    ),
    Effect.provideService(HostProcess.Platform, platform),
  );

const RESTRICTION = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

describe('sandboxBlocked', () => {
  const CHROME = '/home/me/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';

  it.effect('is blocked when our profile on disk names another binary', () =>
    Effect.gen(function* () {
      const files = {
        [RESTRICTION]: '1\n',
        [PreviewBrowserHost.APPARMOR_PROFILE_PATH]: PreviewBrowserHost.apparmorProfile('/home/me/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome'),
      };
      expect(yield* PreviewBrowserHost.sandboxBlocked(CHROME).pipe(withFiles('linux', files))).toBe(true);
      const current = { ...files, [PreviewBrowserHost.APPARMOR_PROFILE_PATH]: PreviewBrowserHost.apparmorProfile(CHROME) };
      expect(yield* PreviewBrowserHost.sandboxBlocked(CHROME).pipe(withFiles('linux', current))).toBe(false);
      const administrators = { ...files, [PreviewBrowserHost.APPARMOR_PROFILE_PATH]: '# local rules\n' };
      expect(yield* PreviewBrowserHost.sandboxBlocked(CHROME).pipe(withFiles('linux', administrators))).toBe(false);
    }),
  );

  it.effect('is blocked when user namespaces are restricted and the AppArmor profile is absent', () =>
    Effect.gen(function* () {
      expect(yield* PreviewBrowserHost.sandboxBlocked().pipe(withFiles('linux', { [RESTRICTION]: '1\n' }))).toBe(true);
    }),
  );

  it.effect('is not blocked once the AppArmor profile exists', () =>
    Effect.gen(function* () {
      const files = { [RESTRICTION]: '1\n', [PreviewBrowserHost.APPARMOR_PROFILE_PATH]: '' };
      expect(yield* PreviewBrowserHost.sandboxBlocked().pipe(withFiles('linux', files))).toBe(false);
    }),
  );

  it.effect('is not blocked when the restriction is off, unreadable, or not Linux', () =>
    Effect.gen(function* () {
      expect(yield* PreviewBrowserHost.sandboxBlocked().pipe(withFiles('linux', { [RESTRICTION]: '0\n' }))).toBe(false);
      expect(yield* PreviewBrowserHost.sandboxBlocked().pipe(withFiles('linux', {}))).toBe(false);
      expect(yield* PreviewBrowserHost.sandboxBlocked().pipe(withFiles('darwin', { [RESTRICTION]: '1\n' }))).toBe(false);
    }),
  );
});

describe('host setup text', () => {
  it('turns the sandbox off only through browser.sandbox: false', () => {
    expect(PreviewBrowserHost.sandboxDisabled({ sandbox: false })).toBe(true);
    expect(PreviewBrowserHost.sandboxDisabled({ sandbox: true })).toBe(false);
  });

  it('spells the setup command with sudo and the running CLI', () => {
    const command = PreviewBrowserHost.browserSetupCommand();
    expect(command.startsWith('sudo ')).toBe(true);
    expect(command.endsWith(' browser setup')).toBe(true);
  });

  it('pins the AppArmor profile to the one binary, escaped, never to a glob', () => {
    const chrome = '/home/me/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
    const profile = PreviewBrowserHost.apparmorProfile(chrome);
    expect(profile.startsWith(PreviewBrowserHost.APPARMOR_PROFILE_HEADER)).toBe(true);
    expect(profile).toContain(`profile overdeck-chromium "${chrome}" flags=(unconfined) {`);
    expect(profile).not.toContain('/**/');
    expect(PreviewBrowserHost.apparmorAttachment('/home/a b/[x]*?{y}^"z\\w/chrome')).toBe(
      '"/home/a b/\\[x\\]\\*\\?\\{y\\}\\^\\"z\\\\w/chrome"',
    );
    expect(() => PreviewBrowserHost.apparmorAttachment('relative/chrome')).toThrow();
    expect(() => PreviewBrowserHost.apparmorAttachment('/home/me/chrome\nrule')).toThrow();
  });
});
