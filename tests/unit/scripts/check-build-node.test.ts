import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '../../..');
const run = (...flags: string[]) =>
  spawnSync(process.execPath, [...flags, join(root, 'scripts/check-build-node.mjs')], { encoding: 'utf8' });

describe('check-build-node (tsdown reads its config with Node\'s type stripping)', () => {
  it('lets a Node that strips types build', () => {
    expect(run()).toMatchObject({ status: 0, stderr: '' });
  });

  it('stops a Node without type stripping and names the version to use', () => {
    const result = run('--no-experimental-strip-types');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Building Overdeck needs Node 22.18 or newer');
  });

  it('is the first step of npm run build, which pan reload runs', () => {
    const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(scripts.build.startsWith('node scripts/check-build-node.mjs && ')).toBe(true);
  });
});
