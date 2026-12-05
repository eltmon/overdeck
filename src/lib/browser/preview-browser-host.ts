// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/PreviewBrowserHost.ts @ c60c07ab2a1
/**
 * Linux host checks for the browser engine (PAN-6037, T3-34): whether the kernel
 * blocks Chromium's sandbox, which shared libraries are missing, and how to explain
 * a failed launch. `pan browser setup` (setup.ts) fixes what these checks find.
 *
 * Adapted from t3code: the AppArmor profile covers Playwright's Chromium download
 * (`overdeck-chromium`); the sandbox is turned off only by `browser.sandbox: false`
 * in ~/.overdeck/config.yaml, never by an environment variable; messages name
 * Overdeck's browser and the `pan` setup command.
 */
import { Effect, FileSystem, Schema } from 'effect';
import { ChildProcess } from 'effect/unstable/process';
import { ChildProcessSpawner } from 'effect/unstable/process/ChildProcessSpawner';

import { panCliInvocation } from '../pan-cli-invocation.js';
import * as HostProcess from './host-process.js';

export const SETUP_SUBCOMMAND = 'browser setup';

export const NO_SANDBOX_SIGNATURE = 'No usable sandbox';
/** What Chromium prints itself when started sandboxed as root. */
const ROOT_SANDBOX_SIGNATURE = 'Running as root without --no-sandbox';

export const sandboxDisabled = (config: { readonly sandbox: boolean }) => config.sandbox === false;

/** `sudo <pan> browser setup`, spelled with the running CLI so a non-PATH install still gets a runnable command. */
export function browserSetupCommand(): string {
  const invocation = panCliInvocation(SETUP_SUBCOMMAND.split(' '));
  const quote = (part: string) => (/^[\w./:=@-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`);
  return ['sudo', invocation.command, ...invocation.args].map(quote).join(' ');
}

/** Set on Ubuntu 23.10+: unprivileged user namespaces need an AppArmor profile. */
const USERNS_RESTRICTION = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
export const APPARMOR_PROFILE_PATH = '/etc/apparmor.d/overdeck-chromium';

/** First line of every profile this module writes; a profile without it is an administrator's. */
export const APPARMOR_PROFILE_HEADER = "# Written by `pan browser setup`: lets Overdeck's browser use Chrome's sandbox.";

/**
 * An absolute path as one AppArmor attachment: quoted, with AppArmor's glob and quote
 * characters escaped so the rule matches exactly this file and nothing else.
 */
export function apparmorAttachment(executable: string): string {
  if (!executable.startsWith('/') || /[\u0000-\u001f\u007f]/.test(executable)) {
    throw new Error(`Cannot write an AppArmor rule for ${JSON.stringify(executable)}: it must be an absolute path without control characters.`);
  }
  return `"${executable.replace(/[\\"*?[\]{}^]/g, (char) => `\\${char}`)}"`;
}

/**
 * Match Ubuntu's Chrome profile; unconfined adds nothing beyond userns. Adapted (security
 * review): t3code attaches to a glob, which any local process could match by creating a file at
 * such a path anywhere (for example under /tmp) and so regain unprivileged user namespaces.
 * Overdeck pins the one Chromium binary setup resolved for the invoking user.
 */
export function apparmorProfile(executable: string): string {
  return `${APPARMOR_PROFILE_HEADER}
# It allows unprivileged user namespaces for this one file only. Its owner can replace the file,
# so anyone who can write ${executable} can use them.
abi <abi/4.0>,
include <tunables/global>

profile overdeck-chromium ${apparmorAttachment(executable)} flags=(unconfined) {
  userns,

  include if exists <local/overdeck-chromium>
}
`;
}

/** Ubuntu 24.04 and Debian 13 use some t64 library names; choose names available through apt. */
export const DEBIAN_PACKAGES: ReadonlyArray<ReadonlyArray<string>> = [
  ['libnss3'],
  ['libglib2.0-0t64', 'libglib2.0-0'],
  ['libatk1.0-0t64', 'libatk1.0-0'],
  ['libatk-bridge2.0-0t64', 'libatk-bridge2.0-0'],
  ['libatspi2.0-0t64', 'libatspi2.0-0'],
  ['libdbus-1-3'],
  ['libx11-6'],
  ['libxcb1'],
  ['libxcomposite1'],
  ['libxdamage1'],
  ['libxext6'],
  ['libxfixes3'],
  ['libxrandr2'],
  ['libxkbcommon0'],
  ['libgbm1'],
  ['libasound2t64', 'libasound2'],
  ['libexpat1'],
];

export class PreviewBrowserSandboxError extends Schema.TaggedErrorClass<PreviewBrowserSandboxError>()(
  'PreviewBrowserSandboxError',
  { setupCommand: Schema.String },
) {
  override get message(): string {
    return `This host blocks the sandbox Overdeck's browser runs in (AppArmor on Ubuntu 23.10+). Run \`${this.setupCommand}\` on the host once to allow it, then try again.`;
  }
}

export class PreviewBrowserLibrariesError extends Schema.TaggedErrorClass<PreviewBrowserLibrariesError>()(
  'PreviewBrowserLibrariesError',
  { setupCommand: Schema.String, libraries: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `This host is missing libraries Overdeck's browser needs (${this.libraries.join(', ')}). Run \`${this.setupCommand}\` on the host to install them, then try again.`;
  }
}

/** Chrome will not start its sandbox as root (crbug.com/638180), which no host setup fixes. */
export class PreviewBrowserRootError extends Schema.TaggedErrorClass<PreviewBrowserRootError>()(
  'PreviewBrowserRootError',
  {},
) {
  override get message(): string {
    return "Overdeck's server is running as root; Chrome's sandbox cannot start. Run Overdeck as a nonroot user. Otherwise set `browser.sandbox: false` under `browser:` in ~/.overdeck/config.yaml and restart the dashboard (`pan restart`); this disables Chrome's sandbox. `pan browser setup` cannot fix root sandboxing.";
  }
}

export type PreviewBrowserHostError =
  | PreviewBrowserSandboxError
  | PreviewBrowserLibrariesError
  | PreviewBrowserRootError;

const MISSING_LIBRARY = /^\s*(\S+) => not found$/gm;
const LOADER_ERROR = /error while loading shared libraries: ([^:\s]+)/;

export const diagnoseLaunchFailure = Effect.fn('PreviewBrowserHost.diagnoseLaunchFailure')(
  function* (input: {
    readonly executable: string;
    readonly output: string;
    readonly setupCommand: string;
  }) {
    const { setupCommand } = input;
    if (input.output.includes(ROOT_SANDBOX_SIGNATURE)) return new PreviewBrowserRootError();
    if (input.output.includes(NO_SANDBOX_SIGNATURE)) {
      // Playwright reports Chrome's refusal to sandbox as root as a sandbox failure too.
      return (yield* HostProcess.UserId) === 0
        ? new PreviewBrowserRootError()
        : new PreviewBrowserSandboxError({ setupCommand });
    }
    if ((yield* HostProcess.Platform) !== 'linux') return undefined;
    const libraries = yield* missingLibraries(input.executable);
    return libraries.length === 0
      ? undefined
      : new PreviewBrowserLibrariesError({ setupCommand, libraries });
  },
);

/** Detect missing libraries with --version; ldd can report misses that NixOS nix-ld provides. */
export const missingLibraries = Effect.fn('PreviewBrowserHost.missingLibraries')(function* (
  executable: string,
) {
  const spawner = yield* ChildProcessSpawner;
  const run = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(ChildProcess.make(command, args, { stdin: 'ignore' }), { includeStderr: true })
      .pipe(
        Effect.timeout('5 seconds'),
        Effect.orElseSucceed(() => ''),
      );
  const versionOutput = yield* run(executable, ['--version']);
  if (LOADER_ERROR.exec(versionOutput) === null) return [];
  return parseMissingLibraries(versionOutput, yield* run('ldd', [executable]));
});

/** The libraries a failed `--version` and `ldd` name (`missingLibraries`' parsing, for callers that run them elsewhere). */
export function parseMissingLibraries(versionOutput: string, lddOutput: string): string[] {
  const loaderError = LOADER_ERROR.exec(versionOutput)?.[1];
  if (loaderError === undefined) return [];
  const listed = [...lddOutput.matchAll(MISSING_LIBRARY)].map((match) => match[1]!);
  return listed.length > 0 ? listed : [loaderError];
}

export const usernsRestricted = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== 'linux') return false;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(USERNS_RESTRICTION).pipe(
    Effect.map((value) => value.trim() === '1'),
    Effect.orElseSucceed(() => false),
  );
}).pipe(Effect.withSpan('PreviewBrowserHost.usernsRestricted'));

/**
 * A profile on disk can still be unloaded; only a failed launch shows that without root.
 * Overdeck's own profile pins one binary, so with an `executable` it must name that binary
 * (Playwright's revision directory changes on upgrade). An administrator's profile is trusted.
 */
export const sandboxBlocked = Effect.fn('PreviewBrowserHost.sandboxBlocked')(function* (executable?: string) {
  if (!(yield* usernsRestricted)) return false;
  const fs = yield* FileSystem.FileSystem;
  const profile = yield* fs.readFileString(APPARMOR_PROFILE_PATH).pipe(Effect.orElseSucceed(() => null));
  if (profile === null) return true;
  if (executable === undefined || !profile.startsWith(APPARMOR_PROFILE_HEADER)) return false;
  return !profile.includes(` ${apparmorAttachment(executable)} `);
});
