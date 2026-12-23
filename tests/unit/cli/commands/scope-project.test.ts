import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { resolveScopeProjectOption, resolveScopeProjectPath } from '../../../../src/cli/commands/scope-project.js';
import { registerProject, unregisterProject, type ProjectConfig } from '../../../../src/lib/projects.js';

let TEST_DIR: string;

beforeEach(() => {
  TEST_DIR = mkdtempSync(join(tmpdir(), 'scope-project-'));
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('resolveScopeProjectOption', () => {
  it('returns the registered key and its path for a key hit', () => {
    const projects = [{ key: 'overdeck', config: { name: 'Overdeck', path: '/projects/overdeck' } }];
    expect(resolveScopeProjectOption('overdeck', projects, TEST_DIR)).toEqual({
      key: 'overdeck',
      path: '/projects/overdeck',
    });
  });

  it('a registered key wins over a same-named directory under cwd', () => {
    mkdirSync(join(TEST_DIR, 'overdeck'), { recursive: true });
    const projects = [{ key: 'overdeck', config: { name: 'Overdeck', path: '/projects/overdeck' } }];
    expect(resolveScopeProjectOption('overdeck', projects, TEST_DIR)).toEqual({
      key: 'overdeck',
      path: '/projects/overdeck',
    });
  });

  it('"./name" selects that directory even when "name" is also a registered key', () => {
    const dir = join(TEST_DIR, 'overdeck');
    mkdirSync(dir, { recursive: true });
    const projects = [{ key: 'overdeck', config: { name: 'Overdeck', path: '/projects/overdeck' } }];
    expect(resolveScopeProjectOption('./overdeck', projects, TEST_DIR)).toEqual({ key: 'overdeck', path: dir });
  });

  it('resolves a relative path to an absolute path', () => {
    const dir = join(TEST_DIR, 'some-dir');
    mkdirSync(dir, { recursive: true });
    expect(resolveScopeProjectOption('some-dir', [], TEST_DIR)).toEqual({ key: 'some-dir', path: dir });
  });

  it('throws with the absolute path tried and the registered keys for a missing path', () => {
    const projects = [{ key: 'overdeck', config: { name: 'Overdeck', path: '/projects/overdeck' } }];
    const missing = join(TEST_DIR, 'nosuch');
    expect(() => resolveScopeProjectOption('nosuch', projects, TEST_DIR)).toThrowError(
      new RegExp(`${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*overdeck`),
    );
  });

  it('throws for a path to a file', () => {
    const filePath = join(TEST_DIR, 'a-file');
    writeFileSync(filePath, 'x', 'utf-8');
    expect(() => resolveScopeProjectOption('a-file', [], TEST_DIR)).toThrow(/is not a directory/);
  });

  it('prints "(none)" for an empty registry', () => {
    expect(() => resolveScopeProjectOption('nosuch', [], TEST_DIR)).toThrow(/\(none\)/);
  });
});

describe('resolveScopeProjectPath', () => {
  const KEY = 'scope-project-path-test';

  afterEach(() => {
    unregisterProject(KEY);
  });

  it('throws for an unmapped issue key, naming the key and the --project flag', () => {
    expect(() => resolveScopeProjectPath('ZZZ-1')).toThrow(/ZZZ-1/);
    expect(() => resolveScopeProjectPath('ZZZ-1')).toThrow(/--project <key\|path>/);
  });

  it('resolves through the registered project that claims the issue prefix', () => {
    const projectConfig: ProjectConfig = { name: 'Scope project path test', path: TEST_DIR, issue_prefix: 'ZZZ' };
    registerProject(KEY, projectConfig);
    expect(resolveScopeProjectPath('ZZZ-1')).toBe(TEST_DIR);
  });
});
