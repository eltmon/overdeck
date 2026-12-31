import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { scanImportClosure } from '../../../apps/desktop/scripts/import-closure.mjs';
import {
  checkDesktopPackSize,
  findForbiddenPackages,
  SERVER_REQUIRED_PACKAGES,
  SERVER_SKIP_PACKAGES,
  withRequiredServerPackages,
} from '../../../apps/desktop/scripts/package-policy.mjs';
import { isUnreadPackageFile, pruneUnreadPackageFiles } from '../../../apps/desktop/scripts/prune-packages.mjs';

/**
 * PAN-5424: PAN-5358's namespace dynamic import of index-builder left a JSDoc
 * `from "@huggingface/transformers"` string reachable in the bundled
 * transformers chunk. scanImportClosure took that string for a real external,
 * so the staged desktop server installed transformers and its ~720 MB of
 * onnxruntime. Since PAN-7824 it does not read comments; the skip stays for a
 * real lazy import.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('desktop package policy', () => {
  it('adds playwright-core to the scanned server packages without changing the input (PAN-6336)', () => {
    const scanned = new Set(['ws']);
    const packages = withRequiredServerPackages(scanned);
    expect([...packages].sort()).toEqual(['playwright-core', 'ws']);
    expect([...scanned]).toEqual(['ws']);
  });

  it('never both requires and skips a server package (PAN-6336)', () => {
    expect(SERVER_REQUIRED_PACKAGES).toContain('playwright-core');
    expect(SERVER_REQUIRED_PACKAGES.filter((name) => SERVER_SKIP_PACKAGES.has(name))).toEqual([]);
  });

  it('does not take a JSDoc example for an import, and skips a real import of @huggingface/transformers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-package-policy-'));
    roots.push(dir);
    writeFileSync(join(dir, 'server.js'), 'import "./transformers.node-abc.js";\nimport { parse } from "yaml";\n');
    writeFileSync(
      join(dir, 'transformers.node-abc.js'),
      '/**\n* import { AutoTokenizer } from "@huggingface/transformers";\n*/\nconst ort = requireFromHere("onnxruntime-node");\nexport {};\n',
    );

    expect(scanImportClosure(dir, ['server.js']).packages).toEqual(new Set(['yaml']));

    writeFileSync(join(dir, 'transformers.node-abc.js'), 'await import("@huggingface/transformers");\n');
    expect(scanImportClosure(dir, ['server.js']).packages).toEqual(new Set(['yaml', '@huggingface/transformers']));
    expect(scanImportClosure(dir, ['server.js'], SERVER_SKIP_PACKAGES).packages).toEqual(new Set(['yaml']));
  });

  it('does not take a dynamic import whose name is only partly known for a package (PAN-7813)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-package-policy-'));
    roots.push(dir);
    writeFileSync(
      join(dir, 'server.js'),
      'import { parse } from "yaml";\nexport const load = (name) => import(`not-shipped/${name}.js`);\n',
    );

    expect(scanImportClosure(dir, ['server.js']).packages).toEqual(new Set(['yaml']));
  });

  it('keeps the pre-existing skips', () => {
    expect(SERVER_SKIP_PACKAGES.has('playwright')).toBe(true);
  });

  it('ships playwright-core: native desktop tabs drive their guests with it (PAN-6050 D-19)', () => {
    expect(SERVER_SKIP_PACKAGES.has('playwright-core')).toBe(false);
  });
});

const writePackageDir = (dir: string, relPath: string) => {
  const pkgDir = join(dir, ...relPath.split('/'));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{}\n');
};

describe('findForbiddenPackages', () => {
  const makeRoot = () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-forbidden-packages-'));
    roots.push(dir);
    return dir;
  };

  it('finds a top-level hit', () => {
    const dir = makeRoot();
    writePackageDir(dir, 'onnxruntime-node');
    expect(findForbiddenPackages(dir)).toEqual(['onnxruntime-node']);
  });

  it('finds a nested hit', () => {
    const dir = makeRoot();
    writePackageDir(dir, 'foo/node_modules/onnxruntime-web');
    expect(findForbiddenPackages(dir)).toEqual([join('foo', 'node_modules', 'onnxruntime-web')]);
  });

  it('finds a scoped hit', () => {
    const dir = makeRoot();
    writePackageDir(dir, '@huggingface/transformers');
    expect(findForbiddenPackages(dir)).toEqual(['@huggingface/transformers']);
  });

  it('returns empty for a clean tree', () => {
    const dir = makeRoot();
    writePackageDir(dir, 'yaml');
    writePackageDir(dir, '@scope/pkg');
    expect(findForbiddenPackages(dir)).toEqual([]);
  });

  it('returns empty for a missing directory', () => {
    const dir = makeRoot();
    expect(findForbiddenPackages(join(dir, 'does-not-exist'))).toEqual([]);
  });
});

describe('checkDesktopPackSize', () => {
  it('passes a tarball under the limit', () => {
    const result = checkDesktopPackSize({ size: 133_300_000, unpackedSize: 300_000_000, entryCount: 100 });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('133.3 MB');
  });

  it('passes a tarball exactly at the limit (inclusive)', () => {
    const result = checkDesktopPackSize({ size: 300_000_000 });
    expect(result.ok).toBe(true);
  });

  it('fails a tarball over the limit', () => {
    const result = checkDesktopPackSize({ size: 515_200_000 });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('515.2 MB');
    expect(result.message).toContain('300.0 MB');
  });

  it('fails closed when size is missing or non-numeric', () => {
    expect(checkDesktopPackSize({ size: 'not-a-number' }).ok).toBe(false);
    expect(checkDesktopPackSize({ size: 'not-a-number' }).message).toContain('could not be measured');
    expect(checkDesktopPackSize(undefined).ok).toBe(false);
    expect(checkDesktopPackSize(undefined).message).toContain('could not be measured');
  });

  it('honors a custom limit', () => {
    expect(checkDesktopPackSize({ size: 100 }, 50).ok).toBe(false);
    expect(checkDesktopPackSize({ size: 50 }, 50).ok).toBe(true);
  });
});

describe('isUnreadPackageFile (PAN-8227)', () => {
  const linux = { platform: 'linux', arch: 'x64' };

  it.each([
    ['onnxruntime-web/dist/ort.wasm', true],
    ['@huggingface/transformers/node_modules/onnxruntime-web/package.json', true],
    ['undici-types/fetch.js', true],
    ['@types/node/package.json', true],
    ['ws/node_modules/@types/node/package.json', true],
    ['onnxruntime-node/dist/index.js', false],
    ['effect/dist/Effect.d.ts', true],
    ['effect/dist/Effect.d.mts', true],
    ['effect/dist/Effect.d.cts', true],
    ['effect/src/Effect.ts', true],
    ['effect/src/Effect.mts', true],
    ['effect/src/Effect.cts', true],
    ['effect/dist/Effect.js.map', true],
    ['yaml/dist/index.js.flow', true],
    ['effect/dist/Effect.js', false],
    ['effect/dist/Effect.mjs', false],
    ['yaml/package.json', false],
    ['yaml/README.md', true],
    ['yaml/docs/usage.MARKDOWN', true],
    ['yaml/docs/usage.mdx', true],
    ['yaml/LICENSE', false],
    ['yaml/LICENSE.md', false],
    ['yaml/licence.markdown', false],
    ['yaml/COPYING.md', false],
    ['yaml/ThirdPartyNotices.md', false],
    ['@types/node/LICENSE', false],
    ['yaml/dist/license.d.ts', true],
    ['sodium-native/prebuilds/linux-x64/sodium-native.node', false],
    ['sodium-native/prebuilds/linux-x64-musl/sodium-native.node', false],
    ['sodium-native/prebuilds/linux-arm64/sodium-native.node', true],
    ['sodium-native/prebuilds/darwin-x64/sodium-native.node', true],
    ['sodium-native/prebuilds/win32-x64/sodium-native.node', true],
    ['sodium-native/prebuilds/ios-arm64-simulator/sodium-native.node', true],
    ['sodium-native/prebuilds/android-arm/sodium-native.node', true],
    ['some-addon/prebuilds/freebsd-x64/addon.node', false],
    ['onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so', false],
    ['onnxruntime-node/bin/napi-v6/linux/arm64/libonnxruntime.so', true],
    ['onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.dylib', true],
    ['onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll', true],
  ])('%s is unread: %s', (path, unread) => {
    expect(isUnreadPackageFile(path, linux)).toBe(unread);
  });

  it('keeps a universal binary folder that names the target CPU', () => {
    const path = 'addon/prebuilds/darwin-x64+arm64/addon.node';
    expect(isUnreadPackageFile(path, { platform: 'darwin', arch: 'arm64' })).toBe(false);
    expect(isUnreadPackageFile(path, linux)).toBe(true);
  });

  it('keeps the binaries of every platform without a target', () => {
    expect(isUnreadPackageFile('sodium-native/prebuilds/darwin-arm64/sodium-native.node', null)).toBe(false);
    expect(isUnreadPackageFile('onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll', null)).toBe(false);
    expect(isUnreadPackageFile('yaml/index.d.ts', null)).toBe(true);
  });
});

describe('pruneUnreadPackageFiles (PAN-8227)', () => {
  const files = [
    'addon/LICENSE',
    'addon/index.js',
    'addon/types/index.d.ts',
    'addon/prebuilds/linux-x64/addon.node',
    'addon/prebuilds/darwin-arm64/addon.node',
  ];
  const stage = () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-prune-packages-'));
    roots.push(dir);
    for (const file of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), 'x\n');
    }
    return dir;
  };

  it('deletes the types, the other platform and the folders that become empty', () => {
    const dir = stage();
    expect(pruneUnreadPackageFiles(dir, { platform: 'linux', arch: 'x64' })).toEqual({ files: 2, bytes: 4 });
    expect(files.filter((file) => existsSync(join(dir, file)))).toEqual([
      'addon/LICENSE',
      'addon/index.js',
      'addon/prebuilds/linux-x64/addon.node',
    ]);
    expect(existsSync(join(dir, 'addon/types'))).toBe(false);
    expect(existsSync(join(dir, 'addon/prebuilds/darwin-arm64'))).toBe(false);
  });

  it('keeps the binaries of every platform with the target null', () => {
    const dir = stage();
    expect(pruneUnreadPackageFiles(dir, null)).toEqual({ files: 1, bytes: 2 });
    expect(existsSync(join(dir, 'addon/prebuilds/linux-x64/addon.node'))).toBe(true);
    expect(existsSync(join(dir, 'addon/prebuilds/darwin-arm64/addon.node'))).toBe(true);
  });
});

describe('check-packages-load.mjs (PAN-8227)', () => {
  const script = resolve(__dirname, '../../../apps/desktop/scripts/check-packages-load.mjs');
  const writeFiles = (dir: string, entries: Record<string, string>) => {
    for (const [file, content] of Object.entries(entries)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
  };
  const run = (folder: string) => {
    copyFileSync(script, join(folder, 'check-packages-load.mjs'));
    return spawnSync(process.execPath, [join(folder, 'check-packages-load.mjs')], { encoding: 'utf8' });
  };

  it('ends with 0 when every dependency loads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desktop-load-check-'));
    roots.push(dir);
    writeFiles(dir, {
      'package.json': '{"dependencies":{"good":"1.0.0"}}',
      'node_modules/good/index.js': 'module.exports = require("node:path");\n',
    });
    expect(run(dir).status).toBe(0);
  });

  it('names each dependency that does not load, also one that only a parent folder could satisfy', () => {
    const parent = mkdtempSync(join(tmpdir(), 'desktop-load-check-'));
    roots.push(parent);
    const dir = join(parent, 'staged');
    writeFiles(parent, {
      'node_modules/pruned-away/index.js': 'module.exports = {};\n',
      'staged/package.json': '{"dependencies":{"good":"1.0.0","broken":"1.0.0","needs-pruned":"1.0.0"}}',
      'staged/node_modules/good/index.js': 'module.exports = {};\n',
      'staged/node_modules/broken/index.js': 'require("./gone.js");\n',
      'staged/node_modules/needs-pruned/index.js': 'require("pruned-away");\n',
    });

    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('broken does not load');
    expect(result.stderr).toContain('needs-pruned does not load');
    expect(result.stderr).not.toContain('good does not load');
  });
});
