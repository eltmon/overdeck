/**
 * PAN-8210: installs the generated `gh` wrappers in a throwaway home and runs
 * them under the real system shells against a stub `gh`. The stub records the
 * argument list of every call it gets, answers `alias list` from a file and
 * exits 3, so nothing here reaches GitHub. Used by `fixgh-*.test.ts`.
 *
 * On macOS both system shells are Bash 3.2. Set `OVERDECK_TEST_BASH` to the path
 * of another Bash (such as a 3.2 build) to run the same cases under it too.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildConversationShimLines, buildGitGuardLines } from '../../../lib/launcher-git-guard.js';

export const STUB_EXIT = 3;

/** Path and Bash version of each shell; the test titles carry the version as evidence. */
export const SHELLS: Array<[path: string, version: string]> = ['/bin/bash', '/bin/sh', process.env.OVERDECK_TEST_BASH ?? '']
  .filter(Boolean)
  .map((path) => [path, execFileSync(path, ['-c', 'echo "${BASH_VERSION:-not Bash}"'], { encoding: 'utf8' }).trim()]);

/** `work` refuses releases and merges, `ship` (the merge role) does not; both refuse aliases. */
export type Wrapper = 'work' | 'ship' | 'flywheel';

export interface FixghResult {
  status: number;
  stdout: string;
  stderr: string;
  /** Argument lists of the calls that reached the stub, `alias list` left out. */
  calls: string[][];
}

export interface FixghFixture {
  guardDirs: Record<Wrapper, string>;
  setAliases(text: string): void;
  run(shell: string, wrapper: Wrapper, args: string[], input?: string): FixghResult;
  dispose(): void;
}

export function createFixghFixture(): FixghFixture {
  const home = mkdtempSync(join(tmpdir(), 'fixgh-'));
  const previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;

  const aliases = join(home, 'aliases');
  const calls = join(home, 'calls');
  const fakeBin = join(home, 'fake-bin');
  const repo = join(home, 'repo');
  mkdirSync(fakeBin);
  mkdirSync(repo);
  writeFileSync(aliases, '');
  // One record per call: every argument ends with NUL, the call with a newline and NUL.
  writeFileSync(join(fakeBin, 'gh'), [
    '#!/bin/sh',
    // Reads stdin here too: an alias lookup that inherits it would eat the caller's input.
    `if [ "$1 $2" = "alias list" ]; then cat >/dev/null; cat '${aliases}'; exit 0; fi`,
    `{ [ "$#" = 0 ] || printf '%s\\0' "$@"; printf '\\n\\0'; } >> '${calls}'`,
    'cat',
    `exit ${STUB_EXIT}`,
    '',
  ].join('\n'));
  chmodSync(join(fakeBin, 'gh'), 0o755);

  const install = (lines: string[]) => execFileSync('/bin/bash', ['-ec', lines.join('\n')], {
    cwd: home,
    stdio: 'ignore',
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  });
  install(buildGitGuardLines('agent-fixgh-work', repo, 'default', 'work'));
  install(buildGitGuardLines('agent-fixgh-ship', repo, 'default', 'ship'));
  install(buildConversationShimLines('conv-fixgh-flywheel', true));
  const guardDirs: Record<Wrapper, string> = {
    work: join(home, 'agents', 'agent-fixgh-work', 'git-guard'),
    ship: join(home, 'agents', 'agent-fixgh-ship', 'git-guard'),
    flywheel: join(home, 'conversations', 'conv-fixgh-flywheel', 'git-guard'),
  };

  return {
    guardDirs,
    setAliases: (text) => writeFileSync(aliases, text),
    run(shell, wrapper, args, input = '') {
      rmSync(calls, { force: true });
      // The wrapper refuses the same read within 30 s; every run here is a first one.
      rmSync(join(guardDirs[wrapper], 'gh-stamps'), { recursive: true, force: true });
      const result = spawnSync(shell, [join(guardDirs[wrapper], 'gh'), ...args], { cwd: home, encoding: 'utf8', input });
      return {
        status: result.status ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
        calls: existsSync(calls)
          ? readFileSync(calls, 'utf8').split('\n\0').slice(0, -1).map((call) => call.split('\0').slice(0, -1))
          : [],
      };
    },
    dispose() {
      if (previousHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    },
  };
}
