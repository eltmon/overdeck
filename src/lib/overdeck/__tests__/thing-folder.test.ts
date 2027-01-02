/** PAN-8318 WI-1: the name of a thing's folder, its parent, and how it is made. */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A home folder with a space and an umlaut. The path helpers read OVERDECK_HOME when they load.
const ROOT = mkdtempSync(join(tmpdir(), 'pan-8318-thing-'));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { makeThingFolder, thingFolderOf, thingName } = await import('../thing-folder.js');

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
});
afterEach(() => closeOverdeckDatabase());
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('thingName', () => {
  it.each([
    ['A space game', 'A space game'],
    ['Make me a game 🚀!', 'Make me a game'],
    ["Grandma's recipes", 'Grandmas recipes'],
    ['🚀🚀🚀', 'My thing'],
    ['?!…', 'My thing'],
    ['---', 'My thing'],
    ['', 'My thing'],
    ['CON', 'My thing'],
    ['nul', 'My thing'],
    ['COM¹', 'My thing'],
    ['Lpt9', 'My thing'],
    ['Console', 'Console'],
    ['..', 'My thing'],
    ['../../etc/passwd', 'etc passwd'],
    ['-rf', 'rf'],
    ['1️⃣ thing', '1 thing'],
    ['👨‍👩‍👧 family', 'family'],
    ['Космическая игра', 'Космическая игра'],
    ['宇宙ゲーム', '宇宙ゲーム'],
    ['अंतरिक्ष खेल', 'अंतरिक्ष खेल'],
    ['a \u0301 b', 'a b'],
    ['Line one\nline two\t end', 'Line one line two end'],
  ])('reads %j as %j', (text, name) => {
    expect(thingName(text)).toBe(name);
  });

  it('cuts 200 letters hard at 50', () => {
    expect(thingName('x'.repeat(200))).toBe('x'.repeat(50));
  });

  it('cuts at the last space that fits, and never in the middle of a character', () => {
    expect(thingName(`${'word '.repeat(9)}enormous ending`)).toBe('word word word word word word word word word');
    expect(thingName(`${'y'.repeat(50)} z`)).toBe('y'.repeat(50));
    expect(Array.from(thingName('𠀋'.repeat(80)))).toHaveLength(50);
  });

  it('gives 1 to 50 code points without a character that a system refuses', () => {
    for (const text of ['a<b>c:d"e/f\\g|h?i*j', 'dot at the end.', 'space at the end ', '🚀'.repeat(200), 'CON.txt', 'AUX ']) {
      const name = thingName(text);
      expect(Array.from(name).length).toBeGreaterThan(0);
      expect(Array.from(name).length).toBeLessThanOrEqual(50);
      expect(name).not.toMatch(/[<>:"/\\|?*.\u0000-\u001f]|[ .]$|^(con|prn|aux|nul|com\d|lpt\d)$/i);
    }
  });
});

describe('makeThingFolder', () => {
  const inHome = (...parts: string[]) => join(HOME, ...parts);

  it('makes the folder below Overdeck and numbers the same name from 2 on', async () => {
    expect(await makeThingFolder('Space game')).toBe(inHome('Overdeck', 'Space game'));
    expect(await makeThingFolder('Space game')).toBe(inHome('Overdeck', 'Space game 2'));
    expect(lstatSync(inHome('Overdeck', 'Space game 2')).isDirectory()).toBe(true);
    expect(readdirSync(HOME)).toEqual(['Overdeck']);
  });

  it.each([
    ['a file', () => writeFileSync(inHome('Overdeck'), 'mine')],
    ['a broken link', () => symlinkSync(inHome('nowhere'), inHome('Overdeck'))],
    ['a Git repository', () => mkdirSync(inHome('Overdeck', '.git'), { recursive: true })],
    ['a worktree', () => { mkdirSync(inHome('Overdeck')); writeFileSync(inHome('Overdeck', '.git'), 'gitdir: /x'); }],
  ])('uses "Overdeck things" when Overdeck is %s, and leaves it as it is', async (_what, arrange) => {
    arrange();
    const before = lstatSync(inHome('Overdeck'));
    const entries = before.isDirectory() ? readdirSync(inHome('Overdeck')) : null;

    expect(await makeThingFolder('Space game')).toBe(inHome('Overdeck things', 'Space game'));

    expect(lstatSync(inHome('Overdeck')).mtimeMs).toBe(before.mtimeMs);
    if (entries) expect(readdirSync(inHome('Overdeck'))).toEqual(entries);
    if (before.isFile()) expect(readFileSync(inHome('Overdeck'), 'utf8')).toBe('mine');
    expect(readdirSync(HOME).sort()).toEqual(['Overdeck', 'Overdeck things']);
  });

  it('goes on to "Overdeck things 2" by the same test', async () => {
    writeFileSync(inHome('Overdeck'), 'mine');
    mkdirSync(inHome('Overdeck things', '.git'), { recursive: true });
    expect(await makeThingFolder('x')).toBe(inHome('Overdeck things 2', 'x'));
  });

  it('gives twenty calls at once twenty folders', async () => {
    const folders = await Promise.all(Array.from({ length: 20 }, () => makeThingFolder('Space game')));
    const names = ['Space game', ...Array.from({ length: 19 }, (_, index) => `Space game ${index + 2}`)];
    expect([...folders].sort()).toEqual(names.map((name) => inHome('Overdeck', name)).sort());
    expect(readdirSync(inHome('Overdeck')).sort()).toEqual([...names].sort());
  });

  it('does not give the name of a deleted folder again while a conversation has it', async () => {
    const first = await makeThingFolder('Überraschung');
    createConversation({ name: 'older', tmuxSession: 'conv-older', cwd: first, harness: 'claude-code' });
    rmSync(first, { recursive: true });

    expect(await makeThingFolder('ÜBERRASCHUNG')).toBe(inHome('Overdeck', 'ÜBERRASCHUNG 2'));
  });
});

describe('thingFolderOf', () => {
  it('answers only for a thing below this home folder', () => {
    const cwd = join(HOME, 'Overdeck', 'x');
    expect(thingFolderOf({ cwd })).toBe(cwd);
    expect(thingFolderOf({ cwd, projectKey: 'game' })).toBeNull();
    expect(thingFolderOf({ cwd: join(HOME, 'Projects', 'Overdeck', 'x') })).toBeNull();
    expect(thingFolderOf({ cwd: join(ROOT, 'other', 'Overdeck', 'x') })).toBeNull();
    expect(thingFolderOf({ cwd: null })).toBeNull();
  });
});
