import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hookNodeCandidates, hookShellCommand, registeredNode, resolveHookNode, type HookNodeOptions } from '../hook-node.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "hook node's ")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function program(...path: string[]): string {
  const file = join(root, ...path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '#!/bin/sh\necho "$0 $*"\n');
  chmodSync(file, 0o755);
  return file;
}

const resolve = (options: HookNodeOptions = {}) => resolveHookNode({ env: { OVERDECK_HOME: join(root, 'home'), PATH: join(root, 'path') }, platform: 'linux', execPath: join(root, 'exec', 'node'), versions: {}, ...options });

describe('resolveHookNode (PAN-8130 D-4)', () => {
  it('takes the managed Node, then the registered one, then the one of this process, then PATH', () => {
    expect(resolve()).toBeNull();
    const onPath = program('path', 'node');
    expect(resolve()).toBe(onPath);
    const own = program('exec', 'node');
    expect(resolve()).toBe(own);
    const registered = program('nvm', 'node');
    expect(resolve({ registered })).toBe(registered);
    const managed = program('home', 'tools', 'bin', 'node');
    expect(resolve({ registered })).toBe(managed);
    expect(hookNodeCandidates({ registered, env: { OVERDECK_HOME: join(root, 'home'), PATH: join(root, 'path') }, platform: 'linux', execPath: own, versions: {} }))
      .toEqual([managed, registered, own, onPath]);
  });

  it('leaves a registered Node that is gone or is no Node', () => {
    const own = program('exec', 'node');
    expect(resolve({ registered: join(root, 'gone', 'node') })).toBe(own);
    expect(resolve({ registered: program('Overdeck.AppImage') })).toBe(own);
    expect(resolve({ registered: 'node' })).toBe(own);
  });

  it('never takes Electron or Bun', () => {
    program('exec', 'node');
    expect(resolve({ versions: { electron: '45.0.0' } })).toBeNull();
    expect(resolve({ versions: { bun: '1.3.0' } })).toBeNull();
    const onPath = program('path', 'node');
    expect(resolve({ versions: { electron: '45.0.0' } })).toBe(onPath);
  });

  it('looks for node.exe on Windows, and for absolute folders of PATH only', () => {
    const exe = program('path', 'node.exe');
    expect(resolve({ platform: 'win32' })).toBe(exe);
    program('path', 'node');
    expect(resolve({ env: { OVERDECK_HOME: join(root, 'home'), PATH: ':.:relative' } })).toBeNull();
  });
});

describe('hookShellCommand (PAN-8130 D-5)', () => {
  const run = (command: string, path: string) => spawnSync('/bin/sh', ['-c', command], { env: { PATH: path }, encoding: 'utf8' }).stdout.trim();

  it('starts the program from a folder with a space, and names its Node', () => {
    const node = program('nvm', 'node');
    const command = hookShellCommand(node, join(root, 'bin', 'overdeck-hook.cjs'), 'Stop');
    expect(run(command, '')).toBe(`${node} ${join(root, 'bin', 'overdeck-hook.cjs')} Stop`);
    expect(registeredNode(command)).toBe(node);
  });

  it('falls back to the node on PATH when its Node is gone', () => {
    const onPath = program('path', 'node');
    expect(run(hookShellCommand(join(root, 'gone', 'node'), '/b/h.cjs', 'Stop'), dirname(onPath))).toBe(`${onPath} /b/h.cjs Stop`);
  });

  it('finds no Node in another command', () => {
    for (const command of ['/x/.overdeck/bin/stop-hook', undefined, 3]) expect(registeredNode(command)).toBeNull();
  });
});
