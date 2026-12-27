import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTrackerTextEnvelope } from '../../tracker/untrusted-text.js';
import { BACKLOG_GITIGNORE, ensureBacklogGitignore, writeIssueBodies } from '../backlog-scratch.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-1999-scratch-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('writeIssueBodies', () => {
  it('writes one envelope file per issue and deletes bodies no longer in the manifest', async () => {
    const bodies = join(dir, 'bodies');
    await mkdir(bodies, { recursive: true });
    await writeFile(join(bodies, 'PAN-9.md'), 'stale', 'utf-8');
    const envelope = buildTrackerTextEnvelope({ source: 'github', kind: 'issue-body', text: 'Body of one.' });

    await writeIssueBodies(bodies, [{ id: 'PAN-1', body: envelope }]);

    expect(await readFile(join(bodies, 'PAN-1.md'), 'utf-8')).toBe(envelope);
    expect(envelope).toContain('Body of one.');
    expect(await readdir(bodies)).toEqual(['PAN-1.md']);
  });

  it('refuses an id that is not a plain issue id and writes nothing outside the bodies dir', async () => {
    const bodies = join(dir, 'bodies');

    await writeIssueBodies(bodies, [{ id: '../x', body: 'escape' }, { id: 'MIN-2', body: 'ok' }]);

    expect(await readdir(bodies)).toEqual(['MIN-2.md']);
    expect((await readdir(dir)).sort()).toEqual(['bodies']);
  });

  it('leaves an unchanged body file untouched', async () => {
    const bodies = join(dir, 'bodies');
    await writeIssueBodies(bodies, [{ id: 'PAN-1', body: 'same' }]);
    const past = new Date('2026-01-01T00:00:00Z');
    await utimes(join(bodies, 'PAN-1.md'), past, past);

    await writeIssueBodies(bodies, [{ id: 'PAN-1', body: 'same' }]);

    expect((await stat(join(bodies, 'PAN-1.md'))).mtimeMs).toBe(past.getTime());
  });
});

describe('ensureBacklogGitignore', () => {
  it('lists the scratch entries', async () => {
    await ensureBacklogGitignore(dir);
    const text = await readFile(join(dir, '.gitignore'), 'utf-8');
    expect(text.trim().split('\n')).toEqual([
      'manifest.json', 'examined-manifest.json', 'order-key.txt', 'examined-order-key.txt', 'sequence-result.json', 'bodies/',
    ]);
  });

  it('preserves an identical file\'s mtime', async () => {
    await writeFile(join(dir, '.gitignore'), BACKLOG_GITIGNORE, 'utf-8');
    const past = new Date('2026-01-01T00:00:00Z');
    await utimes(join(dir, '.gitignore'), past, past);

    await ensureBacklogGitignore(dir);

    expect((await stat(join(dir, '.gitignore'))).mtimeMs).toBe(past.getTime());
  });

  it('rewrites a .gitignore that differs', async () => {
    await writeFile(join(dir, '.gitignore'), 'manifest.json\n', 'utf-8');
    await ensureBacklogGitignore(dir);
    expect(await readFile(join(dir, '.gitignore'), 'utf-8')).toBe(BACKLOG_GITIGNORE);
  });
});
