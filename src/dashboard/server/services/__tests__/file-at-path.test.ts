import { mkdtemp, mkdir, rm, symlink, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PanRpcError } from '@overdeck/contracts';

import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';

const state = vi.hoisted(() => ({ projectPath: '', overdeckHome: '', home: '' }));

vi.mock('../../../../lib/projects.js', () => ({
  listProjectsSync: () => [{ key: 'overdeck', config: { name: 'Overdeck', path: state.projectPath } }],
}));

vi.mock('../../../../lib/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/paths.js')>()),
  get OVERDECK_HOME() {
    return state.overdeckHome;
  },
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => state.home };
});

async function expectPanRpcError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ code });
  await expect(promise).rejects.toBeInstanceOf(PanRpcError);
}

describe('file-at-path', () => {
  let tempRoot: string;
  let projectDir: string;
  let homeDir: string;
  let fakeHome: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'pan-file-at-path-'));
    projectDir = join(tempRoot, 'project');
    homeDir = join(tempRoot, 'overdeck-home');
    fakeHome = join(tempRoot, 'home');
    await mkdir(projectDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await mkdir(fakeHome, { recursive: true });
    state.projectPath = projectDir;
    state.overdeckHome = homeDir;
    state.home = fakeHome;
    vi.stubEnv('OVERDECK_HOME', homeDir);
    closeOverdeckDatabase();
  });

  afterEach(async () => {
    closeOverdeckDatabase();
    vi.unstubAllEnvs();
    await rm(tempRoot, { recursive: true, force: true });
  });

  describe('readFileAtPath', () => {
    it('reads a markdown file under a registered project root', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'docs', 'brief.md');
      await mkdir(join(projectDir, 'docs'), { recursive: true });
      await writeFile(target, 'one\ntwo\nthree');
      const onDiskStat = await stat(target);

      const result = await readFileAtPath({ path: target });

      expect(result).toEqual({
        text: 'one\ntwo\nthree',
        lang: 'markdown',
        mtimeMs: onDiskStat.mtimeMs,
        totalLines: 3,
        writable: true,
      });
    });

    it('reads a markdown file under a registered project root with writable: true', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'docs', 'brief2.md');
      await mkdir(join(projectDir, 'docs'), { recursive: true });
      await writeFile(target, 'body');

      const result = await readFileAtPath({ path: target });

      expect(result.writable).toBe(true);
    });

    it('reads a markdown file under OVERDECK_HOME with writable: true', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(homeDir, 'drafts', 'PAN-3260.md');
      await mkdir(join(homeDir, 'drafts'), { recursive: true });
      await writeFile(target, 'draft body');

      const result = await readFileAtPath({ path: target });

      expect(result.text).toBe('draft body');
      expect(result.lang).toBe('markdown');
      expect(result.writable).toBe(true);
    });

    it('reads a markdown file under $HOME outside every write root with writable: false', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(fakeHome, 'Projects', 'OpenMontage', 'script.md');
      await mkdir(join(fakeHome, 'Projects', 'OpenMontage'), { recursive: true });
      await writeFile(target, 'script body');

      const result = await readFileAtPath({ path: target });

      expect(result.text).toBe('script body');
      expect(result.writable).toBe(false);
    });

    it('rejects a symlink under $HOME that resolves outside it', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const outside = resolve(tempRoot, 'outside.md');
      await writeFile(outside, 'outside');
      const link = join(fakeHome, 'escape.md');
      await symlink(outside, link);

      await expectPanRpcError(readFileAtPath({ path: link }), 'PATH_NOT_ALLOWED');
    });

    it('rejects a sibling-prefix path (<home>2/x.md)', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const siblingDir = `${fakeHome}2`;
      const target = join(siblingDir, 'x.md');
      await mkdir(siblingDir, { recursive: true });
      await writeFile(target, 'sibling');

      await expectPanRpcError(readFileAtPath({ path: target }), 'PATH_NOT_ALLOWED');
    });

    it('rejects a non-markdown file under $HOME with UNSUPPORTED_FILE_TYPE', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(fakeHome, '.aws', 'credentials');
      await mkdir(join(fakeHome, '.aws'), { recursive: true });
      await writeFile(target, 'secret');

      await expectPanRpcError(readFileAtPath({ path: target }), 'UNSUPPORTED_FILE_TYPE');
    });

    it('rejects a .md symlink under $HOME that resolves to a non-markdown file with UNSUPPORTED_FILE_TYPE', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const sshDir = join(fakeHome, '.ssh');
      await mkdir(sshDir, { recursive: true });
      const keyFile = join(sshDir, 'id_rsa');
      await writeFile(keyFile, 'private key');
      const alias = join(fakeHome, 'notes.md');
      await symlink(keyFile, alias);

      await expectPanRpcError(readFileAtPath({ path: alias }), 'UNSUPPORTED_FILE_TYPE');
    });

    it('rejects a path outside every allowlisted root', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const outside = resolve(tempRoot, 'outside.md');
      await writeFile(outside, 'outside');

      await expectPanRpcError(readFileAtPath({ path: outside }), 'PATH_NOT_ALLOWED');
    });

    it('rejects a symlink that resolves outside every allowlisted root', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const outside = resolve(tempRoot, 'outside.md');
      await writeFile(outside, 'outside');
      const link = join(projectDir, 'escape.md');
      await symlink(outside, link);

      await expectPanRpcError(readFileAtPath({ path: link }), 'PATH_NOT_ALLOWED');
    });

    it('rejects an in-root .md symlink whose target is a non-markdown file, with UNSUPPORTED_FILE_TYPE', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const nonMarkdownTarget = join(projectDir, 'package.json');
      await writeFile(nonMarkdownTarget, '{}');
      const alias = join(projectDir, 'alias.md');
      await symlink(nonMarkdownTarget, alias);

      await expectPanRpcError(readFileAtPath({ path: alias }), 'UNSUPPORTED_FILE_TYPE');
    });

    it('rejects a non-markdown extension with UNSUPPORTED_FILE_TYPE', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'src.ts');
      await writeFile(target, 'export {}');

      await expectPanRpcError(readFileAtPath({ path: target }), 'UNSUPPORTED_FILE_TYPE');
    });

    it('rejects a markdown file larger than 1 MiB with FILE_TOO_LARGE and returns no text', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'large.md');
      await writeFile(target, 'a'.repeat(1024 * 1024 + 1));

      const promise = readFileAtPath({ path: target });
      await expectPanRpcError(promise, 'FILE_TOO_LARGE');
      await expect(promise).rejects.not.toHaveProperty('text');
    });

    it('rejects a path that does not exist with FILE_NOT_FOUND', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const missing = join(projectDir, 'missing.md');

      await expectPanRpcError(readFileAtPath({ path: missing }), 'FILE_NOT_FOUND');
    });

    it('treats a Windows drive-letter path as absolute, not rejecting it at the absoluteness gate', async () => {
      // PAN-3260 review fix: `C:\...` starts with neither `/` nor this host's
      // `path.sep`, so the old `path.startsWith(sep)` check rejected every
      // Windows path with PATH_NOT_ALLOWED / "Path must be absolute" even
      // though the dashboard also ships as a Windows desktop app. This path
      // doesn't exist on this (Linux) test host, so it still fails — but it
      // must fail at realpath (FILE_NOT_FOUND), not at the absoluteness check.
      const { readFileAtPath } = await import('../file-at-path.js');

      const promise = readFileAtPath({ path: 'C:\\Users\\test\\notes.md' });
      await expectPanRpcError(promise, 'FILE_NOT_FOUND');
      await expect(promise).rejects.not.toMatchObject({ message: expect.stringContaining('must be absolute') });
    });
  });

  describe('writeFileAtPath', () => {
    it('persists new content and returns the new mtimeMs when expectedMtimeMs matches', async () => {
      const { readFileAtPath, writeFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'brief.md');
      await writeFile(target, 'original');
      const read = await readFileAtPath({ path: target });

      const result = await writeFileAtPath({ path: target, content: 'updated', expectedMtimeMs: read.mtimeMs });

      expect(result.mtimeMs).toBeTypeOf('number');
      const reread = await readFileAtPath({ path: target });
      expect(reread.text).toBe('updated');
    });

    it('rejects a stale expectedMtimeMs with WRITE_CONFLICT and leaves the file unchanged', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'brief.md');
      await writeFile(target, 'original');

      await expectPanRpcError(
        writeFileAtPath({ path: target, content: 'clobber', expectedMtimeMs: 1 }),
        'WRITE_CONFLICT',
      );
      const onDisk = await import('node:fs/promises').then((fs) => fs.readFile(target, 'utf8'));
      expect(onDisk).toBe('original');
    });

    it('writes without a conflict check when expectedMtimeMs is omitted', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'brief.md');
      await writeFile(target, 'original');

      await writeFileAtPath({ path: target, content: 'overwritten' });

      const onDisk = await import('node:fs/promises').then((fs) => fs.readFile(target, 'utf8'));
      expect(onDisk).toBe('overwritten');
    });

    it('never creates a new file — rejects a missing path with FILE_NOT_FOUND', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const missing = join(projectDir, 'new.md');

      await expectPanRpcError(writeFileAtPath({ path: missing, content: 'hello' }), 'FILE_NOT_FOUND');
    });

    it('rejects a path outside every allowlisted root', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const outside = resolve(tempRoot, 'outside.md');
      await writeFile(outside, 'outside');

      await expectPanRpcError(writeFileAtPath({ path: outside, content: 'hi' }), 'PATH_NOT_ALLOWED');
    });

    it('rejects a markdown file under $HOME outside the write roots with PATH_NOT_ALLOWED and leaves it unchanged', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const target = join(fakeHome, 'Projects', 'OpenMontage', 'script.md');
      await mkdir(join(fakeHome, 'Projects', 'OpenMontage'), { recursive: true });
      await writeFile(target, 'original');

      await expectPanRpcError(writeFileAtPath({ path: target, content: 'clobbered' }), 'PATH_NOT_ALLOWED');
      const onDisk = await import('node:fs/promises').then((fs) => fs.readFile(target, 'utf8'));
      expect(onDisk).toBe('original');
    });

    it('rejects a write through an in-root .md symlink to a non-markdown file, leaving it unchanged', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const nonMarkdownTarget = join(projectDir, 'package.json');
      await writeFile(nonMarkdownTarget, '{}');
      const alias = join(projectDir, 'alias.md');
      await symlink(nonMarkdownTarget, alias);

      await expectPanRpcError(writeFileAtPath({ path: alias, content: 'clobbered' }), 'UNSUPPORTED_FILE_TYPE');
      const onDisk = await import('node:fs/promises').then((fs) => fs.readFile(nonMarkdownTarget, 'utf8'));
      expect(onDisk).toBe('{}');
    });
  });

  describe('a file that a person allowed (PAN-7858)', () => {
    const plan = JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { title: 'P', status: 'draft', items: [] } });

    async function allowed(name: string, content: string): Promise<string> {
      const { allowFileOnce, describeOutsideFile } = await import('../outside-files.js');
      const target = join(tempRoot, 'disk', name);
      await mkdir(join(tempRoot, 'disk'), { recursive: true });
      await writeFile(target, content);
      const shown = await describeOutsideFile(target);
      expect(await allowFileOnce(shown.path, shown.identity ?? '')).toMatchObject({ ok: true });
      return shown.path;
    }

    it('is read, never writable, and refused by the write door', async () => {
      const { readFileAtPath, writeFileAtPath } = await import('../file-at-path.js');
      const target = await allowed('a.md', 'one\ntwo');

      expect(await readFileAtPath({ path: target })).toEqual({
        text: 'one\ntwo', lang: 'markdown', mtimeMs: (await stat(target)).mtimeMs, totalLines: 2, writable: false,
      });
      await expectPanRpcError(writeFileAtPath({ path: target, content: 'x' }), 'PATH_NOT_ALLOWED');
      expect((await readFileAtPath({ path: target })).text).toBe('one\ntwo');
    });

    it('keeps the rules for the type and the size', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      expect(await readFileAtPath({ path: await allowed('plan.xbrief.json', plan) })).toMatchObject({ text: plan, writable: false });
      await expectPanRpcError(readFileAtPath({ path: await allowed('data.json', '{}') }), 'UNSUPPORTED_FILE_TYPE');
      await expectPanRpcError(readFileAtPath({ path: await allowed('a.txt', 'text') }), 'UNSUPPORTED_FILE_TYPE');
      await expectPanRpcError(readFileAtPath({ path: await allowed('large.md', 'a'.repeat(1024 * 1024 + 1)) }), 'FILE_TOO_LARGE');
    });
  });

  describe('xBRIEF plans (PAN-7058)', () => {
    const planText = (title: string, version = '0.8') =>
      JSON.stringify({ xBRIEFInfo: { version }, plan: { title, status: 'draft', items: [] } });
    const onDisk = (path: string) => import('node:fs/promises').then((fs) => fs.readFile(path, 'utf8'));

    it('reads a plan in a project as writable, and one elsewhere under $HOME as read-only', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const inside = join(projectDir, 'a plan.xbrief.json');
      const outside = join(fakeHome, 'plan.json');
      await writeFile(inside, planText('In'));
      await writeFile(outside, planText('Out'));

      expect(await readFileAtPath({ path: inside })).toMatchObject({ text: planText('In'), writable: true });
      expect(await readFileAtPath({ path: outside })).toMatchObject({ text: planText('Out'), writable: false });
    });

    it('answers an invalid file named like a plan, so the viewer can show why', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(fakeHome, 'state.xbrief.json');
      await writeFile(target, '{"version":"1"}');

      expect((await readFileAtPath({ path: target })).text).toBe('{"version":"1"}');
    });

    it('refuses every other .json file, even through a link named like a plan', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const secret = join(fakeHome, '.credentials.json');
      await writeFile(secret, '{"token":"xBRIEFInfo"}');
      const alias = join(fakeHome, 'plan.xbrief.json');
      await symlink(secret, alias);
      const markdownAlias = join(fakeHome, 'plan.md');
      await writeFile(join(fakeHome, 'real.xbrief.json'), planText('Real'));
      await symlink(join(fakeHome, 'real.xbrief.json'), markdownAlias);

      await expectPanRpcError(readFileAtPath({ path: secret }), 'UNSUPPORTED_FILE_TYPE');
      await expectPanRpcError(readFileAtPath({ path: alias }), 'UNSUPPORTED_FILE_TYPE');
      await expectPanRpcError(readFileAtPath({ path: markdownAlias }), 'UNSUPPORTED_FILE_TYPE');
    });

    it('keeps the read roots: a plan outside $HOME and every project is refused', async () => {
      const { readFileAtPath } = await import('../file-at-path.js');
      const target = join(tempRoot, 'plan.xbrief.json');
      await writeFile(target, planText('Elsewhere'));

      await expectPanRpcError(readFileAtPath({ path: target }), 'PATH_NOT_ALLOWED');
    });

    it('replaces a plan in a project, keeps its mode and leaves no temporary file', async () => {
      const { readFileAtPath, writeFileAtPath } = await import('../file-at-path.js');
      const { chmod, readdir } = await import('node:fs/promises');
      const target = join(projectDir, 'plan.xbrief.json');
      await writeFile(target, planText('Before'));
      await chmod(target, 0o640);
      const { mtimeMs } = await readFileAtPath({ path: target });

      await writeFileAtPath({ path: target, content: planText('After'), expectedMtimeMs: mtimeMs });

      expect(await onDisk(target)).toBe(planText('After'));
      expect((await stat(target)).mode & 0o777).toBe(0o640);
      expect(await readdir(projectDir)).toEqual(['plan.xbrief.json']);
    });

    it('never overwrites a changed plan, and has no write without the precondition', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'plan.xbrief.json');
      await writeFile(target, planText('Theirs'));

      await expectPanRpcError(writeFileAtPath({ path: target, content: planText('Mine'), expectedMtimeMs: 1 }), 'WRITE_CONFLICT');
      await expectPanRpcError(writeFileAtPath({ path: target, content: planText('Mine') }), 'WRITE_CONFLICT');
      expect(await onDisk(target)).toBe(planText('Theirs'));
    });

    it.each([
      ['an invalid plan', '{"xBRIEFInfo":{"version":"0.8"},"plan":{}}'],
      ['another kind of JSON', '{}'],
      ['a silent format change', planText('Mine', '0.7')],
      ['an unknown version', planText('Mine', '0.9')],
    ])('refuses to save %s over a plan', async (_label, content) => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const target = join(projectDir, 'plan.xbrief.json');
      await writeFile(target, planText('Before'));
      const { mtimeMs } = await stat(target);

      await expectPanRpcError(writeFileAtPath({ path: target, content, expectedMtimeMs: mtimeMs }), 'INVALID_PLAN');
      expect(await onDisk(target)).toBe(planText('Before'));
    });

    it('refuses to write a plan outside the write roots or over a file that is not a plan', async () => {
      const { writeFileAtPath } = await import('../file-at-path.js');
      const outside = join(fakeHome, 'plan.xbrief.json');
      const other = join(projectDir, 'package.json');
      await writeFile(outside, planText('Before'));
      await writeFile(other, '{}');

      for (const [path, code] of [[outside, 'PATH_NOT_ALLOWED'], [other, 'UNSUPPORTED_FILE_TYPE']] as const) {
        const { mtimeMs } = await stat(path);
        await expectPanRpcError(writeFileAtPath({ path, content: planText('Mine'), expectedMtimeMs: mtimeMs }), code);
      }
      expect(await onDisk(other)).toBe('{}');
    });
  });
});
