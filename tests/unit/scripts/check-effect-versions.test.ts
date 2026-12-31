import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'effect-versions-'));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(resolve(__dirname, '../../../scripts/check-effect-versions.mjs'), join(root, 'scripts/check-effect-versions.mjs'));
});
afterEach(() => { rmSync(root, { recursive: true }); });

const check = (manifest: object) => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ workspaces: { packages: [], catalog: { effect: '4.0.0' } }, ...manifest }));
  const { status, stderr } = spawnSync(process.execPath, [join(root, 'scripts/check-effect-versions.mjs')], { encoding: 'utf8' });
  return { status, stderr };
};

describe('check-effect-versions', () => {
  it('wants effect as a development dependency with the version of the catalog', () => {
    expect(check({ devDependencies: { effect: 'catalog:', '@effect/platform-node': '4.0.0' } })).toEqual({ status: 0, stderr: '' });
    expect(check({ devDependencies: { effect: '^4.0.0' } }).stderr).toContain('disagrees with catalog "4.0.0"');
    expect(check({}).stderr).toContain('effect is missing in the root "devDependencies"');
  });

  it('refuses effect and its packages where npm would install them for a user (PAN-7824)', () => {
    for (const [field, name] of [['dependencies', 'effect'], ['dependencies', '@effect/platform-node'], ['optionalDependencies', 'effect'], ['peerDependencies', 'effect']] as const) {
      const { status, stderr } = check({ devDependencies: { effect: 'catalog:' }, [field]: { [name]: '4.0.0' } });
      expect(status).toBe(1);
      expect(stderr).toContain(`${name} must not be in the root "${field}": it is built into dist`);
    }
  });

  it('takes redis, the peer of @effect/platform-node, only as a development dependency (PAN-4551)', () => {
    expect(check({ devDependencies: { effect: 'catalog:', redis: '6.4.0' } }).status).toBe(0);
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const { status, stderr } = check({ devDependencies: { effect: 'catalog:' }, [field]: { redis: '6.4.0' } });
      expect(status).toBe(1);
      expect(stderr).toContain(`redis must not be in the root "${field}"`);
    }
  });
});
