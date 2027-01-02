/** PAN-8318 WI-2: who starts in a folder of their own, and the files of the first message in it. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8318-start-'));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);

const { closeOverdeckDatabase } = await import('../infra.js');
const { copyFirstFiles, leaveStartFolder, startFolder } = await import('../start-folder.js');

const inHome = (...parts: string[]) => join(HOME, ...parts);
const UPLOAD = '0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';

function source(name: string, text = name): string {
  const path = join(ROOT, 'uploads', name);
  mkdirSync(join(ROOT, 'uploads'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('startFolder', () => {
  it.each(['linux', 'darwin', 'win32'] as const)('gives a thing from the first screen its own folder on %s', async (platform) => {
    mkdirSync(inHome('Projects'));
    expect(await startFolder({ simple: true, text: 'A game', platform })).toEqual({ cwd: inHome('Overdeck', 'A game'), made: true });
  });

  it.each(['linux', 'darwin'] as const)('leaves the full view where it was on %s, with and without Projects', async (platform) => {
    expect(await startFolder({ simple: false, text: 'A game', platform })).toEqual({ cwd: HOME, made: false });
    mkdirSync(inHome('Projects'));
    expect(await startFolder({ simple: false, text: 'A game', platform })).toEqual({ cwd: inHome('Projects'), made: false });
    expect(existsSync(inHome('Overdeck'))).toBe(false);
  });

  it('never starts in the whole home folder on Windows', async () => {
    expect(await startFolder({ simple: false, text: '', platform: 'win32' })).toEqual({ cwd: inHome('Overdeck', 'My thing'), made: true });
    expect(existsSync(inHome('Projects'))).toBe(false);
    mkdirSync(inHome('Projects'));
    expect(await startFolder({ simple: false, text: 'x', platform: 'win32' })).toEqual({ cwd: inHome('Projects'), made: false });
  });
});

describe('leaveStartFolder', () => {
  it('takes an empty new folder away, and no other', async () => {
    const empty = await startFolder({ simple: true, text: 'empty' });
    const full = await startFolder({ simple: true, text: 'full' });
    writeFileSync(join(full.cwd, 'index.html'), 'x');

    await leaveStartFolder(empty);
    await leaveStartFolder(full);
    await leaveStartFolder({ cwd: HOME, made: false });

    expect(readdirSync(inHome('Overdeck'))).toEqual(['full']);
    expect(readFileSync(join(full.cwd, 'index.html'), 'utf8')).toBe('x');
  });
});

describe('copyFirstFiles', () => {
  it('puts pictures in Pictures and other files in Files, without the upload id', async () => {
    const cwd = inHome('Overdeck', 'x');
    mkdirSync(cwd, { recursive: true });
    await copyFirstFiles(cwd, [
      source(`${UPLOAD}.png`, 'one'),
      source(`${UPLOAD}-notes.txt`, 'first notes'),
      source(`${UPLOAD}.jpg`, 'two'),
      source(`1b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b-notes.txt`, 'other notes'),
      source(`${UPLOAD}-index.html`, '<p>'),
    ]);

    expect(readdirSync(cwd).sort()).toEqual(['Files', 'Pictures']);
    expect(readdirSync(join(cwd, 'Pictures')).sort()).toEqual(['Picture 1.png', 'Picture 2.jpg']);
    expect(readdirSync(join(cwd, 'Files')).sort()).toEqual(['index.html', 'notes 2.txt', 'notes.txt']);
    expect(readFileSync(join(cwd, 'Files', 'notes.txt'), 'utf8')).toBe('first notes');
    expect(readFileSync(join(cwd, 'Files', 'notes 2.txt'), 'utf8')).toBe('other notes');
  });

  it('never writes over a file, and a copy that fails stops nothing', async () => {
    const cwd = inHome('Overdeck', 'x');
    mkdirSync(join(cwd, 'Pictures'), { recursive: true });
    writeFileSync(join(cwd, 'Pictures', 'Picture 1.png'), 'there');

    await copyFirstFiles(cwd, [join(ROOT, 'missing.txt'), source(`${UPLOAD}.png`, 'new')]);

    expect(readFileSync(join(cwd, 'Pictures', 'Picture 1.png'), 'utf8')).toBe('there');
    expect(readFileSync(join(cwd, 'Pictures', 'Picture 2.png'), 'utf8')).toBe('new');
    expect(console.warn).toHaveBeenCalledOnce();
  });
});
