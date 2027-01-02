import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DOCUMENT_CONTENT_SECURITY_POLICY, documentContentType, firstMediaRead, readDocumentFile } from '../documents/document-reader.js';

// PAN-6052 (P16) WI-B1: the document file reader (D-12). Real fs on a temp folder; the grant root is `site/`.

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pan-6052-docs-'));
  root = join(base, 'site');
  await mkdir(join(root, 'sub'), { recursive: true });
  await mkdir(join(root, 'a', '.git'), { recursive: true });
  await writeFile(join(root, 'index.html'), '<h1>Hi</h1>');
  await writeFile(join(root, 'sub', 'a.css'), 'h1 { color: red }');
  await writeFile(join(root, '.env'), 'SECRET=1');
  await writeFile(join(root, 'a', '.git', 'config'), '[core]');
  await writeFile(join(base, 'secret.txt'), 'outside');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const get = (path: string, range: string | null = null) => readDocumentFile(root, path, { method: 'GET', range });

describe('readDocumentFile', () => {
  it('reads files with their content types', async () => {
    const page = await get('index.html');
    expect(page).toMatchObject({ ok: true, status: 200, contentType: 'text/html; charset=utf-8' });
    expect(page.ok && page.body.toString()).toBe('<h1>Hi</h1>');
    const css = await get('sub/a.css');
    expect(css).toMatchObject({ ok: true, status: 200, contentType: 'text/css; charset=utf-8' });
  });

  it('refuses traversal, dot names, NUL, backslashes and symlinks out of the root', async () => {
    await symlink(join(base, 'secret.txt'), join(root, 'link.txt'));
    for (const path of ['../x', '../secret.txt', '.env', 'a/.git/config', 'index.html\0', 'sub\\a.css', 'link.txt', 'sub//a.css', './index.html', '']) {
      expect(await get(path), path).toMatchObject({ ok: false, status: 404, reason: 'refused' });
    }
    expect(await get('missing.html')).toMatchObject({ ok: false, status: 404, reason: 'missing' });
  });

  it('answers 413 for a non-media file over 50 MiB', async () => {
    await writeFile(join(root, 'big.json'), '');
    await truncate(join(root, 'big.json'), 60 * 1024 * 1024);
    expect(await get('big.json')).toMatchObject({ ok: false, status: 413 });
  });

  it('answers a media range with 206 and the bytes asked for', async () => {
    await writeFile(join(root, 'clip.mp4'), Buffer.alloc(1_000, 7));
    const ranged = await get('clip.mp4', 'bytes=0-99');
    expect(ranged).toMatchObject({ ok: true, status: 206, contentType: 'video/mp4', headers: { 'Content-Range': 'bytes 0-99/1000', 'Accept-Ranges': 'bytes' } });
    expect(ranged.ok && ranged.body.byteLength).toBe(100);
    const open = await get('clip.mp4', 'bytes=900-');
    expect(open).toMatchObject({ status: 206, headers: { 'Content-Range': 'bytes 900-999/1000' } });
    expect(await get('clip.mp4', 'bytes=5000-')).toMatchObject({ ok: false, status: 416 });
  });
});

describe('helpers', () => {
  it('maps content types and media ranges', () => {
    expect(documentContentType('a.SVG')).toBe('image/svg+xml');
    expect(documentContentType('a.pdf')).toBe('application/pdf');
    expect(documentContentType('a.bin')).toBe('application/octet-stream');
    expect(firstMediaRead(null, 'GET')).toEqual({ offset: 0, length: 8 * 1024 * 1024 });
    expect(firstMediaRead('bytes=10-19', 'GET')).toEqual({ offset: 10, length: 10 });
    expect(firstMediaRead('bytes=10-19', 'HEAD')).toEqual({ offset: 0, length: 1 });
    expect(firstMediaRead('bytes=-500', 'GET')).toEqual({ offset: 0, length: 1 });
  });

  it('has the D-12 CSP', () => {
    expect(DOCUMENT_CONTENT_SECURITY_POLICY).toContain("connect-src 'self'");
    expect(DOCUMENT_CONTENT_SECURITY_POLICY).toContain('sandbox allow-scripts allow-same-origin allow-modals allow-forms');
  });
});
