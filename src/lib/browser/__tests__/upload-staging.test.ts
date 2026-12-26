import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { realpathSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { sharedWritableRoots } from '../../agent-isolation/policy.js';
import { browserStagingRoot, createStagedFile, makeStagingDir, newStagingDirPath } from '../upload-staging.js';

describe('upload-staging', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(realpathSync(tmpdir()), 'overdeck-staging-'));
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(dir, { recursive: true, force: true });
  });

  it('places the staging root outside every shared-writable root', () => {
    process.env.OVERDECK_HOME = '/home/me/.overdeck';
    expect(browserStagingRoot()).toBe('/home/me/.overdeck/browser/staging');

    for (const root of sharedWritableRoots('/home/me/.overdeck', [])) {
      expect(relative(root, browserStagingRoot()).startsWith('..')).toBe(true);
    }
  });

  it('creates a 0700 folder and rejects a repeat with EEXIST', async () => {
    const target = newStagingDirPath('drop', dir);
    await makeStagingDir(target);
    expect((await stat(target)).mode & 0o777).toBe(0o700);

    await expect(makeStagingDir(target)).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('creates a fresh 0600 file holding the bytes written through the handle', async () => {
    const target = join(dir, 'staged-file');
    const handle = await createStagedFile(target);
    try {
      await handle.write('hello staged bytes');
    } finally {
      await handle.close();
    }

    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect(await readFile(target, 'utf8')).toBe('hello staged bytes');
  });

  it('rejects a planted symlink with EEXIST and leaves its target unchanged', async () => {
    const outsideDir = join(dir, 'outside');
    await makeStagingDir(outsideDir);
    const outsideTarget = join(outsideDir, 'target.txt');
    await writeFile(outsideTarget, 'original content');

    const plantedLink = join(dir, `link-${randomUUID()}`);
    await symlink(outsideTarget, plantedLink);

    await expect(createStagedFile(plantedLink)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(outsideTarget, 'utf8')).toBe('original content');
  });

  it('rejects an existing regular file with EEXIST and leaves its content unchanged', async () => {
    const target = join(dir, 'existing-file');
    await writeFile(target, 'do not touch');

    await expect(createStagedFile(target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(target, 'utf8')).toBe('do not touch');
  });
});
