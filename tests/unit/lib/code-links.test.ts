/**
 * Tests for portable code links of local paths (PAN-6657 WI-3).
 * Real git in temp repos; no mocks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { codeLinkUrl } from '@overdeck/contracts';
import {
  codeLinkFailureMessage,
  codeLinkForPath,
  codeLinkWarningMessage,
  readRepoIdentity,
} from '../../../src/lib/code-links.js';
import {
  makeFixtureRepo,
  type FixtureRepo,
} from '../../../src/dashboard/server/services/explorer/__tests__/fixture-repo.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function repo(files: Record<string, string>, origin: string | null = 'git@github.com:acme/widget.git'): Promise<FixtureRepo & { real: string }> {
  const fixture = await makeFixtureRepo(files);
  cleanups.push(fixture.cleanup);
  if (origin !== null) await fixture.git('remote', 'add', 'origin', origin);
  return { ...fixture, real: await realpath(fixture.dir) };
}

async function head(fixture: FixtureRepo): Promise<string> {
  return (await fixture.git('rev-parse', 'HEAD')).trim();
}

describe('codeLinkForPath', () => {
  it('links a file at a line with the full HEAD sha', async () => {
    const fixture = await repo({ 'src/a.ts': 'x\n' });
    const sha = await head(fixture);
    const result = await codeLinkForPath(join(fixture.dir, 'src/a.ts'), { line: 42 });
    expect(result).toMatchObject({ ok: true, repo: 'github.com/acme/widget', path: 'src/a.ts', ref: sha, kind: 'file' });
    expect(result.ok && result.url).toBe(codeLinkUrl({ repo: 'github.com/acme/widget', path: 'src/a.ts', line: 42, ref: sha }));
  });

  it('links the top folder without a path parameter and a subfolder with one', async () => {
    const fixture = await repo({ 'sub/a.ts': 'x\n' });
    const top = await codeLinkForPath(fixture.dir);
    expect(top).toMatchObject({ ok: true, path: '', kind: 'dir' });
    expect(top.ok && top.url).not.toContain('path=');
    const sub = await codeLinkForPath(join(fixture.dir, 'sub'));
    expect(sub).toMatchObject({ ok: true, path: 'sub', kind: 'dir' });
    expect(sub.ok && sub.url).toContain('&path=sub&');
  });

  it('fails with no-origin when the repository has no origin', async () => {
    const fixture = await repo({ 'a.ts': 'x\n' }, null);
    expect(await codeLinkForPath(join(fixture.dir, 'a.ts'))).toEqual({ ok: false, reason: 'no-origin' });
  });

  it('fails with origin-not-linkable for a local-path origin', async () => {
    const fixture = await repo({ 'a.ts': 'x\n' }, '/srv/x.git');
    expect(await codeLinkForPath(join(fixture.dir, 'a.ts'))).toEqual({ ok: false, reason: 'origin-not-linkable' });
  });

  it('fails with not-a-repo outside any repository and not-found for a missing path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'code-links-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(await realpath(dir)));
    await writeFile(join(dir, 'a.ts'), 'x\n');
    expect(await codeLinkForPath(join(dir, 'a.ts'))).toEqual({ ok: false, reason: 'not-a-repo' });
    expect(await codeLinkForPath(join(dir, 'missing.ts'))).toEqual({ ok: false, reason: 'not-found' });
  });

  it('warns about an untracked file', async () => {
    const fixture = await repo({ 'a.ts': 'x\n' });
    await writeFile(join(fixture.dir, 'new.ts'), 'y\n');
    const result = await codeLinkForPath(join(fixture.dir, 'new.ts'));
    expect(result.ok && result.warnings).toContain('untracked');
  });

  it('warns that HEAD is unpushed only when no remote branch contains it', async () => {
    const fixture = await repo({ 'a.ts': 'x\n' });
    const unpushed = await codeLinkForPath(join(fixture.dir, 'a.ts'));
    expect(unpushed.ok && unpushed.warnings).toEqual(['unpushed']);
    await fixture.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const pushed = await codeLinkForPath(join(fixture.dir, 'a.ts'));
    expect(pushed.ok && pushed.warnings).toEqual([]);
  });

  it('resolves a symlinked path to the target repo-relative path', async () => {
    const fixture = await repo({ 'src/a.ts': 'x\n' });
    const outside = await mkdtemp(join(tmpdir(), 'code-links-link-'));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    await symlink(join(fixture.dir, 'src/a.ts'), join(outside, 'link.ts'));
    const result = await codeLinkForPath(join(outside, 'link.ts'));
    expect(result).toMatchObject({ ok: true, repo: 'github.com/acme/widget', path: 'src/a.ts', kind: 'file' });
  });
});

describe('readRepoIdentity', () => {
  it('returns the real top level and origin repo key, or null without an origin', async () => {
    const fixture = await repo({ 'sub/a.ts': 'x\n' }, 'https://user:tok@github.com/acme/widget.git');
    expect(await readRepoIdentity(join(fixture.dir, 'sub'))).toEqual({ top: fixture.real, repo: 'github.com/acme/widget' });
    const bare = await repo({ 'a.ts': 'x\n' }, null);
    expect(await readRepoIdentity(bare.dir)).toBeNull();
  });
});

describe('messages', () => {
  it('words failures without printing the origin', () => {
    expect(codeLinkFailureMessage('not-found', 'x.ts')).toBe('Not found: x.ts');
    expect(codeLinkFailureMessage('origin-not-linkable', 'x.ts')).toBe(
      "x.ts is in a repository whose origin isn't a hosted repository Overdeck can link to",
    );
  });

  it('words warnings with a short sha', () => {
    expect(codeLinkWarningMessage('untracked', { path: 'a.ts' })).toBe(
      "warning: a.ts isn't committed, so the link opens only where the file exists",
    );
    expect(codeLinkWarningMessage('unpushed', { path: 'a.ts', ref: '0123456789abcdef' })).toBe(
      "warning: commit 0123456 isn't on any remote branch, so other checkouts may not have it",
    );
  });
});
