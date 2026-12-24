import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../helpers/eventually.js';

// Each case starts real processes, which is slow on a loaded CI runner.
vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = fileURLToPath(new URL('../../../scripts/verify-clean-install.mjs', import.meta.url));

let root: string;
let temp: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-clean-install-'));
  temp = join(root, 'temp');
  mkdirSync(temp);
  mkdirSync(join(root, 'bin'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Starts the check with a stub npx that fills the cache folder it is given, then runs `body`. */
function start(body: string, args = ['1.2.3']) {
  writeFileSync(
    join(root, 'bin', 'npx'),
    `#!/bin/bash\nprintf '%s\\n' "$@" "prefix=$npm_config_prefix" > '${root}/args'\nmkdir -p "$3" && echo data > "$3/file"\n${body}\n`,
  );
  chmodSync(join(root, 'bin', 'npx'), 0o755);
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, TMPDIR: temp },
    stdio: 'ignore',
  });
  return { child, exited: new Promise<number | null>((resolve) => child.on('close', resolve)) };
}

describe('verify-clean-install.mjs (PAN-7178)', () => {
  it('installs with an empty cache and prefix, passes on the right version, and leaves nothing behind', async () => {
    expect(await start('echo 1.2.3').exited).toBe(0);

    const args = readFileSync(join(root, 'args'), 'utf-8');
    expect(args).toContain('@overdeck/core@1.2.3\n--version\n');
    expect(args).toMatch(/--cache\n\S+overdeck-clean-install-\w+\/cache\n/);
    expect(args).toMatch(/prefix=\S+overdeck-clean-install-\w+\/prefix\n/);
    expect(readdirSync(temp)).toEqual([]);
  });

  it.each([
    ['another version is printed', 'echo 1.2.2'],
    ['the install fails', 'echo 1.2.3; exit 1'],
  ])('fails and leaves nothing behind when %s', async (_name, body) => {
    expect(await start(body).exited).toBe(1);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('leaves nothing behind when it is stopped during the install', async () => {
    const { child, exited } = start('exec sleep 60');
    await eventually(() => expect(existsSync(join(root, 'args'))).toBe(true));

    child.kill('SIGTERM');

    expect(await exited).toBe(143);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('refuses a missing or malformed version without starting an install', async () => {
    expect(await start('echo 1.2.3', []).exited).toBe(2);
    expect(await start('echo 1.2.3', ['latest; ls']).exited).toBe(2);
    expect(existsSync(join(root, 'args'))).toBe(false);
  });
});
