/**
 * PAN-5743: the owner-only sweep of the Overdeck home. Everything runs in a temp directory;
 * `os.homedir()` is pointed at one too, so the refusal case can never touch the real home.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakeUserHome = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => fakeUserHome.path };
});

import { tightenOverdeckHome, tightenOverdeckHomeDirectory } from '../../../src/lib/home-permissions.js';

let root: string;
let home: string;
let outside: string;
const mode = (path: string) => statSync(path).mode & 0o777;

function file(path: string, fileMode: number): void {
  writeFileSync(path, '#!/bin/bash\n');
  chmodSync(path, fileMode);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-5743-home-'));
  fakeUserHome.path = join(root, 'user');
  mkdirSync(fakeUserHome.path);
  home = join(root, 'overdeck');
  outside = join(root, 'outside');
  for (const dir of [home, join(home, 'agents', 'agent-a'), join(home, 'conversations', 'conv-b'), join(home, 'logs'), outside]) {
    mkdirSync(dir, { recursive: true });
  }
  chmodSync(home, 0o775);
  chmodSync(join(home, 'agents'), 0o755);
  chmodSync(join(home, 'conversations'), 0o775);
  file(join(home, 'agents', 'agent-a', 'launcher.sh'), 0o755);
  file(join(home, 'agents', 'agent-a', 'continuation-launcher.sh'), 0o775);
  file(join(home, 'conversations', 'conv-b', 'ohmypi-launcher.sh'), 0o744);
  file(join(home, 'agents', 'agent-a', 'state.json'), 0o644);
  file(join(home, 'logs', 'launcher.sh'), 0o755);
  file(join(outside, 'launcher.sh'), 0o755);
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('tightenOverdeckHome (PAN-5743)', () => {
  it('makes the home, agents, conversations and every launcher owner-only, keeping owner bits', async () => {
    const { tightened } = await tightenOverdeckHome(home);
    expect(mode(home)).toBe(0o700);
    expect(mode(join(home, 'agents'))).toBe(0o700);
    expect(mode(join(home, 'conversations'))).toBe(0o700);
    expect(mode(join(home, 'agents', 'agent-a', 'launcher.sh'))).toBe(0o700);
    expect(mode(join(home, 'agents', 'agent-a', 'continuation-launcher.sh'))).toBe(0o700);
    expect(mode(join(home, 'conversations', 'conv-b', 'ohmypi-launcher.sh'))).toBe(0o700);
    expect(tightened).toHaveLength(6);
  });

  it('leaves other files alone: the home at 0700 already keeps them from other users', async () => {
    await tightenOverdeckHome(home);
    expect(mode(join(home, 'agents', 'agent-a', 'state.json'))).toBe(0o644);
    expect(mode(join(home, 'logs', 'launcher.sh'))).toBe(0o755);
  });

  it('never follows a symlinked agent directory or launcher out of the home', async () => {
    symlinkSync(outside, join(home, 'agents', 'agent-linked'));
    symlinkSync(join(outside, 'launcher.sh'), join(home, 'conversations', 'conv-b', 'launcher.sh'));
    await tightenOverdeckHome(home);
    expect(mode(join(outside, 'launcher.sh'))).toBe(0o755);
  });

  it('is a no-op the second time', async () => {
    await tightenOverdeckHome(home);
    expect((await tightenOverdeckHome(home)).tightened).toEqual([]);
  });

  it('tolerates a home with no agents or conversations directory, and a missing home', async () => {
    rmSync(join(home, 'agents'), { recursive: true });
    rmSync(join(home, 'conversations'), { recursive: true });
    expect((await tightenOverdeckHome(home)).tightened).toEqual([home]);
    expect((await tightenOverdeckHome(join(root, 'missing'))).tightened).toEqual([]);
  });

  it("refuses the user's home directory and /", async () => {
    chmodSync(fakeUserHome.path, 0o755);
    expect((await tightenOverdeckHome(fakeUserHome.path)).tightened).toEqual([]);
    expect(await tightenOverdeckHomeDirectory(fakeUserHome.path)).toBe(false);
    expect(mode(fakeUserHome.path)).toBe(0o755);
    expect((await tightenOverdeckHome('/')).tightened).toEqual([]);
  });

  it('tightenOverdeckHomeDirectory changes only the home directory', async () => {
    expect(await tightenOverdeckHomeDirectory(home)).toBe(true);
    expect(mode(home)).toBe(0o700);
    expect(mode(join(home, 'agents'))).toBe(0o755);
  });
});
