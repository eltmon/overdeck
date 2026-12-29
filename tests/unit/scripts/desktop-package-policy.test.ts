import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { scanImportClosure } from '../../../apps/desktop/scripts/import-closure.mjs';
import {
  checkDesktopPackSize,
  findForbiddenPackages,
  SERVER_REQUIRED_PACKAGES,
  SERVER_SKIP_PACKAGES,
  withRequiredServerPackages,
} from '../../../apps/desktop/scripts/package-policy.mjs';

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
