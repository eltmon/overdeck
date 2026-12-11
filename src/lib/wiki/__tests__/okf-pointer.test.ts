import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readOkfBundlePointer } from '../okf-pointer.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'okf-pointer-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('readOkfBundlePointer', () => {
  it('returns the trimmed bundle value', async () => {
    const file = join(dir, '.okf.yml');
    await writeFile(file, 'bundle: "  ../knowledge  "\n');
    await expect(readOkfBundlePointer(file)).resolves.toBe('../knowledge');
  });

  it('returns null for a missing file', async () => {
    await expect(readOkfBundlePointer(join(dir, '.okf.yml'))).resolves.toBeNull();
  });

  it('returns null for a file with no bundle key', async () => {
    const file = join(dir, '.okf.yml');
    await writeFile(file, 'other: value\n');
    await expect(readOkfBundlePointer(file)).resolves.toBeNull();
  });

  it('returns null for a YAML list', async () => {
    const file = join(dir, '.okf.yml');
    await writeFile(file, '- bundle\n- other\n');
    await expect(readOkfBundlePointer(file)).resolves.toBeNull();
  });
});
