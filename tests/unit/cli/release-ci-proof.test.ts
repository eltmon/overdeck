/** PAN-7810: a release takes the green CI run as the proof and never starts the test suite. */
import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ commands: [] as string[], ci: [] as Array<{ ok: boolean; isRunning: boolean; detail: string }>, desktop: { ok: true, isRunning: false, detail: 'built' }, trial: { ok: true, isRunning: false, detail: 'ran' }, failing: '' }));
vi.mock('child_process', async (original) => {
  const start = (command: string): string => {
    state.commands.push(command);
    if (command === state.failing) throw new Error(`${command} failed`);
    if (command.includes('--show-toplevel')) return process.cwd();
    if (command.includes('--abbrev-ref HEAD')) return 'main';
    // No tag has the name of the new version.
    if (command.includes('refs/tags/')) throw new Error('no tag');
    return '';
  };
  return {
    ...await original<typeof import('child_process')>(),
    execSync: start,
    execFileSync: (file: string, args: string[]) => start([file, ...args].join(' ')),
    spawn: () => { throw new Error('nothing may be started'); },
  };
});
vi.mock('../../../src/lib/release/ci-run-check.js', () => ({ checkCiRun: async () => (state.ci.length > 1 ? state.ci.shift() : state.ci[0]) }));
vi.mock('../../../src/lib/release/desktop-build-check.js', () => ({ checkDesktopBuild: async () => state.desktop, checkWindowsTrial: async () => state.trial }));
vi.mock('../../../src/lib/deploy/build-from-origin.js', () => ({ resolveBunBinary: async () => { throw new Error('preflight passed'); } }));
vi.mock('../../../src/cli/exit.js', () => ({ exitCli: async (code: number) => { throw new Error(`exit ${code}`); } }));

import { registerReleaseCommands } from '../../../src/cli/commands/release.js';

const GREEN = { ok: true, isRunning: false, detail: 'green on main' };
let printed: string[];
/** Runs `pan release …` and gives how it ended. */
async function release(...args: string[]): Promise<string> {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerReleaseCommands(program);
  for (const command of program.commands[0]!.commands) command.exitOverride().configureOutput({ writeErr: () => {} });
  try {
    await program.parseAsync(['node', 'pan', 'release', ...args]);
    return 'done';
  } catch (error) {
    return (error as Error).message;
  }
}

beforeEach(() => {
  state.commands = [];
  state.ci = [GREEN];
  state.failing = '';
  state.trial = { ok: true, isRunning: false, detail: 'ran' };
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((line = '') => { printed.push(String(line)); });
});

describe('pan release and the tests', () => {
  it.each([
    [['check'], 'done'],
    [['stable', '--version', '999.0.0'], 'preflight passed'],
    [['canary', '--version', '999.0.0-canary.1'], 'preflight passed'],
  ])('%j builds, and never starts the test suite', async (args, end) => {
    expect(await release(...args)).toBe(end);
    expect(state.commands).toContain('npm run build');
    expect(state.commands.filter((command) => /npm (run )?test|vitest/.test(command))).toEqual([]);
    expect(printed.join('\n')).toContain('Tests on CI: green on main');
  });

  it.each(['stable', 'canary'])('%s stops before the build when CI is not green', async (channel) => {
    state.ci = [{ ok: false, isRunning: false, detail: 'failure on main: the-run' }];
    expect(await release(channel, '--version', channel === 'stable' ? '999.0.0' : '999.0.0-canary.1')).toBe('exit 1');
    expect(state.commands).not.toContain('npm run build');
    expect(state.commands.filter((command) => /^git (tag -a|commit|add)/.test(command))).toEqual([]);
    expect(printed.join('\n')).toContain('failure on main: the-run');
  });

  it('check is red when CI is red, and looks once more at a run that was still going', async () => {
    const running = { ok: false, isRunning: true, detail: 'still running' };
    state.ci = [running, GREEN];
    expect(await release('check')).toBe('done');
    state.ci = [running];
    expect(await release('check')).toBe('exit 1');
  });

  it.each(['stable', 'canary'])('%s does not know --skip-tests any more', async (channel) => {
    expect(await release(channel, '--skip-tests')).toContain("unknown option '--skip-tests'");
  });
});

/** PAN-8242: a version needs a green Windows trial of its files. */
describe('pan release and the Windows trial', () => {
  it.each([
    [['check']],
    [['stable', '--version', '999.0.0']],
    [['canary', '--version', '999.0.0-canary.1']],
  ])('%j is red when only the trial is red, and tags nothing', async (args) => {
    state.trial = { ok: false, isRunning: false, detail: 'failure: the-trial' };
    expect(await release(...args)).toBe('exit 1');
    // `check` builds in any case; a release stops before the build.
    if (args[0] !== 'check') expect(state.commands).not.toContain('npm run build');
    expect(state.commands.filter((command) => /^git (tag -a|commit|add)/.test(command))).toEqual([]);
    expect(printed.join('\n')).toContain('failure: the-trial');
  });
});

/** PAN-8143: the build judges the packages of bun.lock, and not what an older install left behind. */
describe('pan release and the installed packages', () => {
  const INSTALL = 'bun install --force --frozen-lockfile';

  it.each([
    [['check'], 'done'],
    [['stable', '--version', '999.0.0'], 'preflight passed'],
    [['canary', '--version', '999.0.0-canary.1'], 'preflight passed'],
  ])('%j installs from bun.lock before it builds', async (args, end) => {
    expect(await release(...args)).toBe(end);
    expect(state.commands).toContain(INSTALL);
    expect(state.commands.indexOf(INSTALL)).toBeLessThan(state.commands.indexOf('npm run build'));
    expect(printed.join('\n')).toContain('Dependencies: installed again from bun.lock');
  });

  it.each([
    [['check']],
    [['stable', '--version', '999.0.0']],
    [['canary', '--version', '999.0.0-canary.1']],
  ])('%j builds nothing when the install fails', async (args) => {
    state.failing = INSTALL;
    expect(await release(...args)).toBe('exit 1');
    expect(state.commands).not.toContain('npm run build');
    expect(state.commands.filter((command) => command.includes('clean-install-check.mjs'))).toEqual([]);
    expect(state.commands.filter((command) => /^git (tag -a|commit|add)/.test(command))).toEqual([]);
    expect(printed.join('\n')).toMatch(/✗.* Dependencies: bun install --force --frozen-lockfile failed, nothing was built/);
  });
});
