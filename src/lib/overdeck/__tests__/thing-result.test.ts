/** PAN-8319 WI-1: which conversation is a simple thing, and the title and version of its page. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8319-result-'));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { markBeganInSimpleView } = await import('../home-view.js');
const { beganAsSimpleThing, isInSimpleThing, isSimpleThingFolder } = await import('../thing-folder.js');
const { readThingPage, titleOf } = await import('../thing-result.js');

const folder = join(HOME, 'Overdeck', 'Space game');
const read = () => readThingPage(folder, 'Space game');
const put = (name: string, text: string, seconds = 1_000) => {
  writeFileSync(join(folder, name), text);
  utimesSync(join(folder, name), seconds, seconds);
};

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
});
afterEach(() => closeOverdeckDatabase());
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('titleOf', () => {
  it.each([
    ['<!doctype html><title>Star Hopper</title>', 'Star Hopper'],
    ['<title>\n  Rock &amp; roll \n &ndash; caf&eacute; &#128640;</title>', 'Rock & roll – café 🚀'],
    ['<!-- <title>Old</title> --><title>New</title><title>Second</title>', 'New'],
    ['<body><svg><title>Icon</title></svg><p>x</p>', null],
    ['<title>   </title>', null],
    ['<p>no title</p>', null],
    [`<title>${'ä'.repeat(200)}</title>`, 'ä'.repeat(80)],
    ['<title>Cut off by the 64 KiB', 'Cut off by the 64 KiB'],
  ])('%s', (html, title) => {
    expect(titleOf(html)).toBe(title);
  });
});

describe('readThingPage', () => {
  it('reads the title, and takes the name of the folder without one', async () => {
    put('index.html', '<title>Star Hopper</title>');
    expect(await read()).toMatchObject({ title: 'Star Hopper', changedAt: new Date(1_000_000).toISOString() });
    put('index.html', '<p>x</p>');
    expect(await read()).toMatchObject({ title: 'Space game' });
  });

  it('has another version when a file at the top or one level below changes, comes or goes', async () => {
    put('index.html', '<title>a</title>');
    mkdirSync(join(folder, 'Pictures'));
    const versions = [(await read())!.version];
    expect((await read())!.version).toBe(versions[0]);
    put('index.html', '<title>b</title>', 1_001);
    versions.push((await read())!.version);
    put('Pictures/ship.svg', '<svg/>', 1_002);
    versions.push((await read())!.version);
    unlinkSync(join(folder, 'Pictures', 'ship.svg'));
    put('style.css', 'p{}', 1_003);
    versions.push((await read())!.version);
    expect(new Set(versions).size).toBe(4);
  });

  it('does not count dot files', async () => {
    put('index.html', '<title>a</title>');
    const before = (await read())!.version;
    put('.notes', 'x', 5_000);
    expect((await read())!.version).toBe(before);
  });

  it('has no page without the exact name, for a folder of that name, and for a folder that is gone', async () => {
    put('game.html', 'x');
    put('Index.html', 'x');
    expect(await read()).toBeNull();
    rmSync(join(folder, 'Index.html'));
    mkdirSync(join(folder, 'index.html'));
    expect(await read()).toBeNull();
    rmSync(folder, { recursive: true });
    expect(await read()).toBeNull();
  });

  it('has no page when the file or the folder is a link to another place', async () => {
    mkdirSync(join(ROOT, 'private'));
    writeFileSync(join(ROOT, 'private', 'index.html'), '<title>Secret</title>');
    symlinkSync(join(ROOT, 'private', 'index.html'), join(folder, 'index.html'));
    expect(await read()).toBeNull();
    rmSync(folder, { recursive: true });
    symlinkSync(join(ROOT, 'private'), folder);
    expect(await read()).toBeNull();
  });
});

describe('simple things', () => {
  const conversation = (name: string, cwd: string, simple: boolean) => {
    createConversation({ name, tmuxSession: `conv-${name}`, cwd, harness: 'claude-code' });
    if (simple) markBeganInSimpleView(name);
    return { name, cwd };
  };

  it('needs the folder of a thing and a start in the simple view', () => {
    expect(beganAsSimpleThing(conversation('game', folder, true))).toBe(true);
    expect(beganAsSimpleThing(conversation('full', join(HOME, 'Overdeck', 'Other'), false))).toBe(false);
    expect(beganAsSimpleThing(conversation('home', HOME, true))).toBe(false);
    expect(beganAsSimpleThing({ name: 'game', cwd: folder, projectKey: 'shop' })).toBe(false);
    expect([folder, join(HOME, 'Overdeck', 'Other'), HOME].map(isSimpleThingFolder)).toEqual([true, false, false]);
  });

  it('finds a file by its real path, also when the home folder is reached through a link', async () => {
    conversation('game', folder, true);
    conversation('full', join(HOME, 'Overdeck', 'Other'), false);
    mkdirSync(join(HOME, 'Overdeck', 'Other'));
    expect(await isInSimpleThing(join(folder, 'sub', 'a.html'))).toBe(true);
    expect(await isInSimpleThing(join(HOME, 'Overdeck', 'Other', 'index.html'))).toBe(false);
    expect(await isInSimpleThing(join(HOME, 'Overdeck', 'Space game 2', 'index.html'))).toBe(false);

    const elsewhere = join(ROOT, 'disk');
    mkdirSync(join(elsewhere, 'Space game'), { recursive: true });
    rmSync(join(HOME, 'Overdeck'), { recursive: true });
    symlinkSync(elsewhere, join(HOME, 'Overdeck'));
    expect(await isInSimpleThing(join(elsewhere, 'Space game', 'index.html'))).toBe(true);
  });
});
