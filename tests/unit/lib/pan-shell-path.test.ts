/**
 * PAN-7056: `ensurePanOnShellPath` appends a guarded PATH line to startup
 * files so a fresh shell can find `pan`. Every case injects `home`, `env`,
 * `platform` and `shimDir` — none of this ever touches the real home.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ensurePanOnShellPath,
  findPanPathLine,
  manualPathLine,
  persistentPathEnv,
} from '../../../src/lib/pan-shell-path.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-shell-path-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function defaultShimDir(h: string): string {
  return join(h, '.overdeck', 'cli-bin');
}

function makeExecutable(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}

describe('persistentPathEnv', () => {
  it('drops segments that end in node_modules/.bin', () => {
    expect(persistentPathEnv('/x/_npx/ab/node_modules/.bin:/usr/bin')).toBe('/usr/bin');
  });

  it('passes through a PATH with no node_modules/.bin segment', () => {
    expect(persistentPathEnv('/usr/bin:/bin')).toBe('/usr/bin:/bin');
  });

  it('returns an empty string for undefined', () => {
    expect(persistentPathEnv(undefined)).toBe('');
  });

  it('keeps the drives of a Windows PATH together', () => {
    expect(persistentPathEnv('C:\\x\\node_modules\\.bin;C:\\Windows;D:\\npm', 'win32')).toBe('C:\\Windows;D:\\npm');
  });
});

describe('manualPathLine', () => {
  it('renders an export line for the given directory', () => {
    expect(manualPathLine('/h/.overdeck/cli-bin')).toBe('export PATH="$PATH:/h/.overdeck/cli-bin"');
  });
});

describe('ensurePanOnShellPath: zsh', () => {
  it('adds the line to ~/.zshenv when pan is only in a node_modules/.bin segment', async () => {
    const npxBin = join(home, '_npx', 'abc', 'node_modules', '.bin');
    makeExecutable(join(npxBin, 'pan'));

    const env = { SHELL: '/bin/zsh', PATH: `${npxBin}:/usr/bin` };
    const shimDir = defaultShimDir(home);

    const first = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(first).toEqual({ status: 'added', files: [join(home, '.zshenv')] });
    const written = readFileSync(join(home, '.zshenv'), 'utf8');
    expect(written).toContain('/.overdeck/cli-bin');

    const second = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(second).toEqual({ status: 'configured', file: join(home, '.zshenv') });
    expect(readFileSync(join(home, '.zshenv'), 'utf8')).toBe(written);
  });

  it('returns configured without writing when .zshrc has only a commented mention', async () => {
    writeFileSync(join(home, '.zshrc'), '# export PATH="$PATH:$HOME/.overdeck/cli-bin"\n');
    const env = { SHELL: '/bin/zsh', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({ status: 'configured', file: join(home, '.zshrc') });

    const line = await findPanPathLine({ env, home });
    expect(line).toEqual({ file: join(home, '.zshrc'), active: false });

    expect(() => readFileSync(join(home, '.zshenv'))).toThrow();
  });
});

describe('ensurePanOnShellPath: bash', () => {
  it('writes .bashrc and the existing .bash_profile, and does not create .profile', async () => {
    writeFileSync(join(home, '.bash_profile'), '');
    const env = { SHELL: '/bin/bash', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({
      status: 'added',
      files: [join(home, '.bashrc'), join(home, '.bash_profile')],
    });
    expect(readFileSync(join(home, '.bashrc'), 'utf8')).toContain('/.overdeck/cli-bin');
    expect(readFileSync(join(home, '.bash_profile'), 'utf8')).toContain('/.overdeck/cli-bin');
    expect(() => readFileSync(join(home, '.profile'))).toThrow();
  });

  it('writes .bashrc and .profile in an empty home', async () => {
    const env = { SHELL: '/bin/bash', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({
      status: 'added',
      files: [join(home, '.bashrc'), join(home, '.profile')],
    });
  });
});

describe('ensurePanOnShellPath: fish', () => {
  it('creates conf.d/overdeck.fish', async () => {
    const env = { SHELL: '/usr/bin/fish', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    const target = join(home, '.config', 'fish', 'conf.d', 'overdeck.fish');
    expect(result).toEqual({ status: 'added', files: [target] });
    expect(readFileSync(target, 'utf8')).toContain('/.overdeck/cli-bin');
  });
});

describe('ensurePanOnShellPath: reachable', () => {
  it('returns reachable without writing when pan is in another persistent directory', async () => {
    const otherDir = join(home, 'usr-bin');
    makeExecutable(join(otherDir, 'pan'));
    const env = { SHELL: '/bin/bash', PATH: otherDir };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({ status: 'reachable', path: join(otherDir, 'pan') });
    expect(() => readFileSync(join(home, '.bashrc'))).toThrow();
  });

  it('adds the startup line when only the shim directory is on PATH', async () => {
    const shimDir = defaultShimDir(home);
    makeExecutable(join(shimDir, 'pan'));
    const env = { SHELL: '/bin/bash', PATH: shimDir };

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({ status: 'added', files: [join(home, '.bashrc'), join(home, '.profile')] });
  });

  it('returns reachable without writing when the shim directory comes first on PATH but another directory also has pan', async () => {
    const shimDir = defaultShimDir(home);
    makeExecutable(join(shimDir, 'pan'));
    const otherDir = join(home, 'usr-bin');
    makeExecutable(join(otherDir, 'pan'));
    const env = { SHELL: '/bin/bash', PATH: `${shimDir}:${otherDir}` };

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({ status: 'reachable', path: join(otherDir, 'pan') });
    expect(() => readFileSync(join(home, '.bashrc'))).toThrow();
  });
});

describe('ensurePanOnShellPath: manual', () => {
  it('returns manual for a non-default Overdeck home', async () => {
    const shimDir = join(home, 'other-home', 'cli-bin');
    const env = { SHELL: '/bin/bash', PATH: '/usr/bin' };

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({
      status: 'manual',
      reason: 'OVERDECK_HOME is not the default home',
      line: manualPathLine(shimDir),
    });
    expect(() => readFileSync(join(home, '.bashrc'))).toThrow();
  });

  it('returns manual under sudo', async () => {
    const env = { SHELL: '/bin/bash', PATH: '/usr/bin', SUDO_UID: '1000' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({
      status: 'manual',
      reason: 'running under sudo',
      line: manualPathLine(shimDir),
    });
    expect(() => readFileSync(join(home, '.bashrc'))).toThrow();
  });

  it('returns manual for an unknown shell', async () => {
    const env = { SHELL: '/bin/tcsh', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result).toEqual({
      status: 'manual',
      reason: 'Overdeck does not know the startup file of this shell',
      line: manualPathLine(shimDir),
    });
  });

  it('returns manual with the error text when a write target is a directory', async () => {
    mkdirSync(join(home, '.zshenv'));
    const env = { SHELL: '/bin/zsh', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(result.status).toBe('manual');
    if (result.status === 'manual') {
      expect(result.reason).toMatch(/EISDIR|directory/i);
      expect(result.line).toBe(manualPathLine(shimDir));
    }
  });
});

describe('ensurePanOnShellPath: unsupported', () => {
  it('returns unsupported on win32', async () => {
    const env = { SHELL: '/bin/bash', PATH: '/usr/bin' };
    const shimDir = defaultShimDir(home);

    const result = await ensurePanOnShellPath({ env, home, platform: 'win32', shimDir });
    expect(result).toEqual({ status: 'unsupported' });
  });
});

describe('ensurePanOnShellPath: real bash', () => {
  it('makes pan reachable after sourcing .bashrc twice, with the shim directory once on PATH', async () => {
    const shimDir = defaultShimDir(home);
    const env = { SHELL: '/bin/bash', PATH: '/usr/bin' };

    const added = await ensurePanOnShellPath({ env, home, platform: 'linux', shimDir });
    expect(added.status).toBe('added');

    makeExecutable(join(shimDir, 'pan'));

    const proc = spawnSync(
      'bash',
      ['-c', '. "$HOME/.bashrc"; . "$HOME/.bashrc"; command -v pan; echo "$PATH"'],
      { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' },
    );

    expect(proc.status).toBe(0);
    const lines = proc.stdout.trim().split('\n');
    expect(lines[0]).toBe(join(shimDir, 'pan'));
    const finalPath = lines[1].split(':');
    expect(finalPath.filter((segment) => segment === shimDir)).toHaveLength(1);
  });
});
