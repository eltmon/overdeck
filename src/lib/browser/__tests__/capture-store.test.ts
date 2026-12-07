import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BROWSER_CAPTURE_NAME_PATTERN } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BrowserCaptureError,
  agentCapturesRoot,
  captureLabelForUrl,
  captureName,
  capturePath,
  capturesDir,
  commitCapturePartFile,
  deleteCapture,
  listCaptures,
  newCapturePartFile,
  pruneCaptures,
  writeCapture,
} from '../captures/capture-store.js';

// PAN-6052 (P16) WI-A2: the captures folder. Real fs on a temp home; `now` is passed, files are aged with utimes.

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T10:15:00Z');

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6052-captures-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const age = async (path: string, ms: number) => {
  const when = new Date(NOW - ms);
  await utimes(path, when, when);
};

const expectNotFound = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(BrowserCaptureError);
  expect((error as BrowserCaptureError).code).toBe('capture_not_found');
};

describe('capture names', () => {
  it('follows D-2', () => {
    const name = captureName('screenshot', captureLabelForUrl('http://localhost:5173/x'), NOW, 'png');
    expect(name).toMatch(/^browser-screenshot-localhost-5173-20261206T101500Z-[0-9a-f]{8}\.png$/);
    expect(BROWSER_CAPTURE_NAME_PATTERN.test(name)).toBe(true);
    expect(captureName('recording', 'Docs.Example.COM', NOW, 'webm')).toMatch(/^browser-recording-docs-example-com-/);
    expect(captureName('recording', '***', NOW, 'mp4')).toMatch(/^browser-recording-page-/);
    expect(captureName('screenshot', 'a'.repeat(80), NOW, 'png')).toContain(`-${'a'.repeat(48)}-2026`);
    expect(captureLabelForUrl(null)).toBe('page');
    expect(captureLabelForUrl('about:blank')).toBe('page');
  });
});

describe('writeCapture and listCaptures', () => {
  it('writes a 0600 file in a 0700 folder and lists it first', async () => {
    const older = await writeCapture(home, captureName('screenshot', 'old', NOW, 'png'), new Uint8Array([1]));
    await age(older.path, DAY);
    const capture = await writeCapture(home, captureName('screenshot', 'localhost', NOW, 'png'), new Uint8Array([1, 2, 3]), {
      pageUrl: 'http://localhost/',
    });
    expect(capture).toMatchObject({ kind: 'screenshot', sizeBytes: 3, mimeType: 'image/png', pageUrl: 'http://localhost/' });
    expect((await stat(capture.path)).mode & 0o777).toBe(0o600);
    expect((await stat(await capturesDir(home))).mode & 0o777).toBe(0o700);

    const list = await listCaptures(home);
    expect(list.captures.map((entry) => entry.name)).toEqual([capture.name, older.name]);
    expect(list.captures[0]).toMatchObject({ kind: 'screenshot', sizeBytes: 3 });
    expect(list).toMatchObject({ count: 2, totalBytes: 4, directory: await capturesDir(home) });
    expect((await listCaptures(home, 1)).captures).toHaveLength(1);
  });

  it('ignores files outside the pattern and never overwrites', async () => {
    const dir = await capturesDir(home);
    await writeFile(join(dir, 'notes.txt'), 'x');
    const name = captureName('screenshot', 'a', NOW, 'png');
    await writeCapture(home, name, new Uint8Array([1]));
    await expect(writeCapture(home, name, new Uint8Array([2]))).rejects.toThrow();
    expect((await listCaptures(home)).count).toBe(1);
  });

  it('commits a part file under its capture name', async () => {
    const part = await newCapturePartFile(home);
    await writeFile(part, new Uint8Array([1, 2]));
    const capture = await commitCapturePartFile(home, part, captureName('recording', 'a', NOW, 'webm'), { truncated: true });
    expect(capture).toMatchObject({ kind: 'recording', mimeType: 'video/webm', sizeBytes: 2, truncated: true });
    expect((await stat(capture.path)).mode & 0o777).toBe(0o600);
    await expect(commitCapturePartFile(home, join(home, 'x.part'), captureName('recording', 'a', NOW, 'webm'))).rejects.toThrow();
  });
});

describe('capturePath', () => {
  it('refuses traversal, unknown names and a symlink pointing outside', async () => {
    await expectNotFound(capturePath(home, '../../etc/passwd'));
    await expectNotFound(capturePath(home, captureName('screenshot', 'missing', NOW, 'png')));
    const outside = join(home, 'secret.png');
    await writeFile(outside, 'secret');
    const linkName = captureName('screenshot', 'link', NOW, 'png');
    await symlink(outside, join(await capturesDir(home), linkName));
    await expectNotFound(capturePath(home, linkName));
    await expectNotFound(deleteCapture(home, linkName));
  });

  it('resolves and deletes a capture', async () => {
    const capture = await writeCapture(home, captureName('screenshot', 'a', NOW, 'png'), new Uint8Array([1]));
    expect(await capturePath(home, capture.name)).toBe(capture.path);
    await deleteCapture(home, capture.name);
    await expectNotFound(capturePath(home, capture.name));
  });
});

describe('pruneCaptures', () => {
  it('deletes old user and agent captures and stale part files, and keeps newer ones', async () => {
    const old = await writeCapture(home, captureName('screenshot', 'old', NOW, 'png'), new Uint8Array([1]));
    await age(old.path, 31 * DAY);
    const kept = await writeCapture(home, captureName('screenshot', 'kept', NOW, 'png'), new Uint8Array([1]));
    await age(kept.path, 29 * DAY);

    const agentDir = join(agentCapturesRoot(home), 'agent-pan-1');
    await mkdir(agentDir, { recursive: true });
    const agentOld = join(agentDir, 'tab-1.png');
    const agentNew = join(agentDir, 'tab-2.png');
    await writeFile(agentOld, 'x');
    await writeFile(agentNew, 'x');
    await age(agentOld, 31 * DAY);
    await age(agentNew, DAY);

    const stalePart = await newCapturePartFile(home);
    const livePart = await newCapturePartFile(home);
    await writeFile(stalePart, 'x');
    await writeFile(livePart, 'x');
    await age(stalePart, 2 * 60 * 60 * 1000);
    await age(livePart, 10 * 60 * 1000);

    // A symlink is never followed or removed, even when old.
    const outside = join(home, 'outside.png');
    await writeFile(outside, 'x');
    await age(outside, 400 * DAY);
    await symlink(outside, join(agentDir, 'link.png'));

    expect(await pruneCaptures({ home, now: NOW, retentionDays: 30 })).toEqual({ removed: 3 });
    expect((await readdir(await capturesDir(home))).sort()).toEqual([livePart.split('/').pop(), kept.name].sort());
    expect((await readdir(agentDir)).sort()).toEqual(['link.png', 'tab-2.png']);
    expect((await stat(outside)).isFile()).toBe(true);
  });

  it('deletes every part file at dashboard start (allParts)', async () => {
    const part = await newCapturePartFile(home);
    await writeFile(part, 'x');
    expect(await pruneCaptures({ home, now: NOW, retentionDays: 30, allParts: true })).toEqual({ removed: 1 });
  });

  it('answers zero when no folder exists yet', async () => {
    expect(await pruneCaptures({ home, now: NOW, retentionDays: 1 })).toEqual({ removed: 0 });
  });
});
