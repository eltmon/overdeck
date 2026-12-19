/**
 * PAN-6712 WI-2: npm, bun, yarn and pnpm workspace detection, against an
 * in-memory file list and reader.
 */
import { describe, expect, it } from 'vitest';

import { detectJsLayout, readRootPackageName } from '../layout-js.js';
import type { ReadText } from '../types.js';

function repo(contents: Record<string, string>): { files: string[]; readText: ReadText } {
  return {
    files: Object.keys(contents).sort(),
    readText: async (path) => contents[path] ?? null,
  };
}

describe('detectJsLayout', () => {
  it('reads the array form of workspaces with each member name', async () => {
    const { files, readText } = repo({
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
      'packages/a/package.json': JSON.stringify({ name: '@demo/a' }),
      'packages/b/package.json': JSON.stringify({ name: '@demo/b' }),
      'packages/b/src/index.ts': 'export {}',
      'tools/package.json': JSON.stringify({ name: 'tools' }),
    });
    const result = await detectJsLayout(files, readText);
    expect(result).toEqual({
      packages: [
        { dir: 'packages/a', name: '@demo/a', layout: 'npm-workspaces' },
        { dir: 'packages/b', name: '@demo/b', layout: 'npm-workspaces' },
      ],
      dependencies: [],
      warnings: [],
    });
  });

  it('reads the object form of workspaces', async () => {
    const { files, readText } = repo({
      'package.json': JSON.stringify({ workspaces: { packages: ['./packages/contracts', 'src/dashboard/server/'] } }),
      'packages/contracts/package.json': JSON.stringify({ name: '@overdeck/contracts' }),
      'packages/other/package.json': JSON.stringify({ name: 'other' }),
      'src/dashboard/server/package.json': JSON.stringify({ name: 'server' }),
    });
    const result = await detectJsLayout(files, readText);
    expect(result.packages.map((p) => [p.dir, p.name])).toEqual([
      ['packages/contracts', '@overdeck/contracts'],
      ['src/dashboard/server', 'server'],
    ]);
  });

  it('drops a member a negation names', async () => {
    const { files, readText } = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*', '!packages/legacy'] }),
      'packages/a/package.json': JSON.stringify({ name: 'a' }),
      'packages/legacy/package.json': JSON.stringify({ name: 'legacy' }),
    });
    const result = await detectJsLayout(files, readText);
    expect(result.packages.map((p) => p.dir)).toEqual(['packages/a']);
  });

  it('reads pnpm-workspace.yaml and marks its members pnpm-workspaces', async () => {
    const { files, readText } = repo({
      'package.json': JSON.stringify({ name: 'root' }),
      'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n',
      'apps/web/package.json': JSON.stringify({ name: 'web' }),
    });
    const result = await detectJsLayout(files, readText);
    expect(result.packages).toEqual([{ dir: 'apps/web', name: 'web', layout: 'pnpm-workspaces' }]);
  });

  it('names a member without a name by its directory', async () => {
    const { files, readText } = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/nameless/package.json': JSON.stringify({ private: true }),
    });
    const result = await detectJsLayout(files, readText);
    expect(result.packages).toEqual([{ dir: 'packages/nameless', name: 'nameless', layout: 'npm-workspaces' }]);
  });

  it('returns no packages without a workspaces key', async () => {
    const { files, readText } = repo({
      'package.json': JSON.stringify({ name: 'single' }),
      'packages/a/package.json': JSON.stringify({ name: 'a' }),
    });
    expect(await detectJsLayout(files, readText)).toEqual({ packages: [], dependencies: [], warnings: [] });
  });

  it('warns once for an invalid package.json', async () => {
    const { files, readText } = repo({
      'package.json': '{ not json',
      'packages/a/package.json': JSON.stringify({ name: 'a' }),
    });
    const result = await detectJsLayout(files, readText);
    expect(result.packages).toEqual([]);
    expect(result.warnings).toEqual(['package.json is not valid JSON; its workspaces were not read']);
  });

  it('warns for an invalid pnpm-workspace.yaml', async () => {
    const { files, readText } = repo({ 'pnpm-workspace.yaml': 'packages: [unclosed\n' });
    const result = await detectJsLayout(files, readText);
    expect(result.warnings).toEqual(['pnpm-workspace.yaml is not valid YAML; its workspaces were not read']);
  });
});

describe('readRootPackageName', () => {
  it('returns the name, or null for a missing name, invalid JSON or no file', () => {
    expect(readRootPackageName(JSON.stringify({ name: 'demo' }))).toBe('demo');
    expect(readRootPackageName(JSON.stringify({ private: true }))).toBeNull();
    expect(readRootPackageName('{')).toBeNull();
    expect(readRootPackageName(null)).toBeNull();
  });
});
