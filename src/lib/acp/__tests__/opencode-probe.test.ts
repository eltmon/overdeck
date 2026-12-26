import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetOpenCodeCli, probeOpenCodeCli } from '../opencode-probe.js';

const HELP_1X = '      --port         port to listen on\n      --hostname     hostname to listen on\n';
const HELP_2X = 'USAGE\n  opencode acp [flags]\n\nFLAGS\n  --login    Run auth login instead of starting the server\n';

let home: string;
let binary: string;

/** A stand-in for the CLI: `--version` prints `version`, `acp --help` prints `help`. */
const cli = (version: string, help: string) =>
  vi.fn(async (_path: string, args: readonly string[]) => (args[0] === '--version' ? version : help));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'overdeck-opencode-probe-'));
  binary = join(home, 'opencode');
  await writeFile(binary, 'first install');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('OpenCode version probe (PAN-7028)', () => {
  it('recognizes 1.x with its control server and 2.x over stdio', async () => {
    expect(await probeOpenCodeCli(binary, { overdeckHome: home, run: cli('1.19.6\n', HELP_1X) }))
      .toEqual({ version: '1.19.6', mode: 'control-server' });
    await writeFile(binary, 'an upgrade to the 2.x install');
    expect(await probeOpenCodeCli(binary, { overdeckHome: home, run: cli('opencode v2.6.6\n', HELP_2X) }))
      .toEqual({ version: '2.6.6', mode: 'stdio' });
  });

  it('runs the binary once, and answers later launches from disk until the binary changes', async () => {
    const run = cli('opencode v2.6.6', HELP_2X);
    await probeOpenCodeCli(binary, { overdeckHome: home, run });
    expect(run).toHaveBeenCalledTimes(2);

    // Every launch is a new host process, so the second one gets a fresh module.
    vi.resetModules();
    const nextProcess = await import('../opencode-probe.js');
    const link = join(home, 'link');
    await symlink(binary, link);
    for (const path of [binary, link]) {
      expect(await nextProcess.probeOpenCodeCli(path, { overdeckHome: home, run })).toEqual({ version: '2.6.6', mode: 'stdio' });
    }
    expect(run).toHaveBeenCalledTimes(2);

    await writeFile(binary, 'an upgraded install');
    const upgraded = cli('opencode v2.7.0', HELP_2X);
    expect(await probeOpenCodeCli(binary, { overdeckHome: home, run: upgraded })).toMatchObject({ version: '2.7.0' });
    expect(upgraded).toHaveBeenCalledTimes(2);
  });

  it('keeps one answer per binary, and probes a forgotten one again', async () => {
    const other = join(home, 'other');
    await writeFile(other, 'x');
    const run = cli('opencode v2.6.6', HELP_2X);
    const runOther = cli('1.19.6', HELP_1X);
    await probeOpenCodeCli(binary, { overdeckHome: home, run });
    await probeOpenCodeCli(other, { overdeckHome: home, run: runOther });

    await forgetOpenCodeCli(binary, home);
    await probeOpenCodeCli(binary, { overdeckHome: home, run });
    expect(await probeOpenCodeCli(other, { overdeckHome: home, run: runOther })).toMatchObject({ mode: 'control-server' });
    expect(run).toHaveBeenCalledTimes(4);
    expect(runOther).toHaveBeenCalledTimes(2);
  });

  it('probes again when the cache file is damaged', async () => {
    await mkdir(join(home, 'cache'));
    await writeFile(join(home, 'cache', 'opencode-cli.json'), '{ half');
    expect(await probeOpenCodeCli(binary, { overdeckHome: home, run: cli('opencode v2.6.6', HELP_2X) })).toMatchObject({ version: '2.6.6' });
    expect(JSON.parse(await readFile(join(home, 'cache', 'opencode-cli.json'), 'utf8'))).toMatchObject({ [binary]: { mode: 'stdio' } });
  });

  it.each([
    ['a future version', 'opencode v3.0.0', HELP_2X, /does not support OpenCode 3\.0\.0 .*1\.x and 2\.x/],
    ['a development build', '0.0.0-dev-202611170722', HELP_1X, /does not support OpenCode 0\.0\.0 /],
    ['output with no version', 'opencode nightly', HELP_2X, /does not support OpenCode opencode nightly /],
    ['a 2.x that takes the 1.x flags', 'opencode v2.9.0', HELP_1X, /cannot start OpenCode 2\.9\.0 .*takes --hostname and --port/],
    ['a 1.x without them', '1.99.0', HELP_2X, /cannot start OpenCode 1\.99\.0 .*does not take --hostname and --port/],
  ])('refuses %s, names it, and does not cache the refusal', async (_label, version, help, message) => {
    const run = cli(version, help);
    await expect(probeOpenCodeCli(binary, { overdeckHome: home, run })).rejects.toThrow(message);
    await expect(probeOpenCodeCli(binary, { overdeckHome: home, run })).rejects.toThrow(binary);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('names the binary when it cannot be run', async () => {
    const run = vi.fn(async () => { throw new Error('spawn EACCES'); });
    await expect(probeOpenCodeCli(binary, { overdeckHome: home, run }))
      .rejects.toThrow(`Could not read the version of OpenCode at ${binary}: spawn EACCES`);
  });
});
