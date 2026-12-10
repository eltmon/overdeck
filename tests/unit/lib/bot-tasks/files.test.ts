/** PAN-6363 WI-2: bot task file confinement, snapshots, link tokens and content types. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FILE_TOKEN_RE,
  MAX_BOT_TASK_FILE_BYTES,
  MAX_BOT_TASK_FILES,
  MAX_LIVE_SNAPSHOT_BYTES,
  contentTypeFor,
  hashFileToken,
  mintFileToken,
  removeSnapshot,
  resolveSendFile,
  safeFileName,
  snapshotFiles,
  snapshotPath,
} from '../../../../src/lib/bot-tasks/files.js';

const TASK_ID = 'bt_0123456789abcdef';

let root: string;
let workspace: string;
let outside: string;
let overdeckHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6363-files-'));
  workspace = join(root, 'workspace');
  outside = join(root, 'outside');
  overdeckHome = join(root, 'home', '.overdeck');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(overdeckHome, { recursive: true });
  writeFileSync(join(workspace, 'clip.mp4'), 'video-bytes');
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  writeFileSync(join(overdeckHome, 'access-tokens.json'), '{}');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('resolveSendFile (PAN-6363 D-5)', () => {
  it('accepts a regular file inside an agent cwd, relative or absolute', async () => {
    const rule = { kind: 'agent' as const, cwd: workspace, overdeckHome };
    await expect(resolveSendFile('clip.mp4', rule)).resolves.toMatchObject({ ok: true, name: 'clip.mp4', bytes: 11 });
    await expect(resolveSendFile(join(workspace, 'clip.mp4'), rule)).resolves.toMatchObject({ ok: true, name: 'clip.mp4' });
  });

  it('refuses a file outside the agent cwd', async () => {
    await expect(resolveSendFile(join(outside, 'secret.txt'), { kind: 'agent', cwd: workspace, overdeckHome }))
      .resolves.toEqual({ ok: false, code: 'file-outside-workspace' });
  });

  it('refuses a symlink inside the cwd that points outside it (ac1)', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link.txt'));
    await expect(resolveSendFile('link.txt', { kind: 'agent', cwd: workspace, overdeckHome }))
      .resolves.toEqual({ ok: false, code: 'file-outside-workspace' });
  });

  it('answers not-a-file, file-not-found and file-forbidden (ac2)', async () => {
    mkdirSync(join(workspace, 'dir'));
    const agent = { kind: 'agent' as const, cwd: workspace, overdeckHome };
    await expect(resolveSendFile('dir', agent)).resolves.toEqual({ ok: false, code: 'not-a-file' });
    await expect(resolveSendFile('missing.mp4', agent)).resolves.toEqual({ ok: false, code: 'file-not-found' });

    const tokens = join(overdeckHome, 'access-tokens.json');
    await expect(resolveSendFile(tokens, { kind: 'root', overdeckHome })).resolves.toEqual({ ok: false, code: 'file-forbidden' });
    const homeCwd = { kind: 'agent' as const, cwd: join(root, 'home'), overdeckHome };
    await expect(resolveSendFile('.overdeck/access-tokens.json', homeCwd)).resolves.toEqual({ ok: false, code: 'file-forbidden' });
  });

  it('lets a root sender attach any other regular file', async () => {
    await expect(resolveSendFile(join(outside, 'secret.txt'), { kind: 'root', overdeckHome }))
      .resolves.toMatchObject({ ok: true, name: 'secret.txt', bytes: 7 });
  });
});

describe('snapshotFiles (PAN-6363 D-6)', () => {
  it('copies byte-identical files with mode 0600 into a 0700 directory, and removes them (ac3)', async () => {
    writeFileSync(join(workspace, 'thumb.png'), Buffer.from([0, 1, 2, 255]));
    await snapshotFiles(TASK_ID, [{ realPath: join(workspace, 'clip.mp4') }, { realPath: join(workspace, 'thumb.png') }], overdeckHome);

    const first = snapshotPath(TASK_ID, 0, overdeckHome);
    const second = snapshotPath(TASK_ID, 1, overdeckHome);
    expect(readFileSync(first, 'utf8')).toBe('video-bytes');
    expect([...readFileSync(second)]).toEqual([0, 1, 2, 255]);
    expect(statSync(first).mode & 0o777).toBe(0o600);
    expect(statSync(second).mode & 0o777).toBe(0o600);
    expect(statSync(join(overdeckHome, 'bot-tasks', TASK_ID)).mode & 0o777).toBe(0o700);
    expect(statSync(join(overdeckHome, 'bot-tasks')).mode & 0o777).toBe(0o700);

    await removeSnapshot(TASK_ID, overdeckHome);
    expect(existsSync(join(overdeckHome, 'bot-tasks', TASK_ID))).toBe(false);
    await expect(removeSnapshot(TASK_ID, overdeckHome)).resolves.toBeUndefined();
  });

  it('removes the task directory when one copy fails (ac3)', async () => {
    await expect(snapshotFiles(
      TASK_ID,
      [{ realPath: join(workspace, 'clip.mp4') }, { realPath: join(workspace, 'gone.mp4') }],
      overdeckHome,
    )).rejects.toThrow();
    expect(existsSync(join(overdeckHome, 'bot-tasks', TASK_ID))).toBe(false);
  });

  it('refuses a task id that is not bt_ plus 16 hex', async () => {
    await expect(removeSnapshot('../escape', overdeckHome)).rejects.toThrow('invalid bot task id');
    await expect(snapshotFiles('bt_x', [], overdeckHome)).rejects.toThrow('invalid bot task id');
  });
});

describe('file link tokens (PAN-6363 NFR-3)', () => {
  it('mints a 43-character token and stores only its SHA-256 hex (ac4)', () => {
    const { token, hash } = mintFileToken();
    expect(token).toHaveLength(43);
    expect(token).toMatch(FILE_TOKEN_RE);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashFileToken(token)).toBe(hash);
    expect(mintFileToken().token).not.toBe(token);
    expect(FILE_TOKEN_RE.test(`${token}x`)).toBe(false);
    expect(FILE_TOKEN_RE.test(`${token.slice(1)}=`)).toBe(false);
  });
});

describe('content types and names (PAN-6363 D-19)', () => {
  it('maps extensions case-insensitively, else octet-stream (ac5)', () => {
    expect(contentTypeFor('clip.MP4')).toBe('video/mp4');
    expect(contentTypeFor('notes.txt')).toBe('text/plain; charset=utf-8');
    expect(contentTypeFor('photo.JPEG')).toBe('image/jpeg');
    expect(contentTypeFor('archive.tar.xz')).toBe('application/octet-stream');
    expect(contentTypeFor('README')).toBe('application/octet-stream');
  });

  it('keeps only safe characters, caps the length, and falls back to file', () => {
    expect(safeFileName('my "clip"; v2.mp4')).toBe('my clip v2.mp4');
    expect(safeFileName('ü.mp4')).toBe('.mp4');
    expect(safeFileName('x'.repeat(200))).toHaveLength(120);
    expect(safeFileName('???')).toBe('file');
    expect(safeFileName('..')).toBe('file');
  });

  it('exports the D-7 limits', () => {
    expect(MAX_BOT_TASK_FILES).toBe(4);
    expect(MAX_BOT_TASK_FILE_BYTES).toBe(1_073_741_824);
    expect(MAX_LIVE_SNAPSHOT_BYTES).toBe(4_294_967_296);
  });
});
