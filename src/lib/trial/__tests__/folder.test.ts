/** PAN-8467 WI-3: the folder of a trial, its mark, what was made in it, and that nothing else is ever deleted. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../database/driver.js';
import {
  deleteTrialFolder,
  finishTrialDeletes,
  makeTrialFolder,
  readTrialMark,
  trialFolderOf,
  whatWasMade,
  writeTrialMark,
} from '../folder.js';

let home: string;
let folder: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'trial-folder-')));
  folder = trialFolderOf(home);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('the mark', () => {
  it('is written with the folder, which only its owner can read', async () => {
    const mark = await makeTrialFolder(folder);
    expect(await readTrialMark(folder)).toEqual(mark);
    expect(readdirSync(folder).sort()).toEqual(['cfg', 'home', 'od', 'tmp', 'trial.json']);
    for (const name of ['', 'od', 'home', 'cfg', 'tmp']) expect(statSync(join(folder, name)).mode & 0o777, name).toBe(0o700);
  });

  it('takes the place of an empty folder, which a crash can leave, and of nothing else', async () => {
    mkdirSync(folder);
    await makeTrialFolder(folder);
    rmSync(join(folder, 'trial.json'));
    await expect(makeTrialFolder(folder)).rejects.toThrow('EEXIST');
  });

  it('is not read behind a link', async () => {
    const real = join(home, 'real');
    await makeTrialFolder(real);
    symlinkSync(real, folder);
    expect(await readTrialMark(folder)).toBeNull();
  });
});

describe('what was made', () => {
  it('names at most five of each and counts all', async () => {
    await makeTrialFolder(folder);
    expect(await whatWasMade(folder)).toEqual({ conversations: { names: [], total: 0 }, files: { names: [], total: 0 } });
    const db = openDatabase(join(folder, 'od', 'overdeck.db'));
    db.exec('CREATE TABLE conversations (name TEXT, title TEXT, created_at INTEGER, cleared_to_conv_id TEXT)');
    for (let n = 1; n <= 8; n += 1) db.exec(`INSERT INTO conversations VALUES ('c${n}', ${n === 1 ? 'NULL' : `'Title ${n}'`}, ${n}, NULL)`);
    db.exec("INSERT INTO conversations VALUES ('old', 'Cleared', 0, 'c1')");
    db.close();
    for (const name of ['.claude', 'notes.txt', 'AppData']) writeFileSync(join(folder, 'home', name), '');
    expect(await whatWasMade(folder)).toEqual({
      conversations: { names: ['c1', 'Title 2', 'Title 3', 'Title 4', 'Title 5'], total: 8 },
      files: { names: ['notes.txt'], total: 1 },
    });
  });

  it('names what is in the folder of a thing, and no folder that is still empty', async () => {
    await makeTrialFolder(folder);
    const homeOfTrial = join(folder, 'home');
    const files = async () => (await whatWasMade(folder)).files;
    for (const parent of ['Overdeck', 'Overdeck things 2']) mkdirSync(join(homeOfTrial, parent, 'Space game'), { recursive: true });
    expect(await files()).toEqual({ names: [], total: 0 });
    writeFileSync(join(homeOfTrial, 'Overdeck/Space game/game.html'), '');
    writeFileSync(join(homeOfTrial, 'Overdeck/Space game/.git'), '');
    mkdirSync(join(homeOfTrial, 'Overdeck things 2/Space game/sounds'));
    writeFileSync(join(homeOfTrial, 'Overdeck/loose.txt'), '');
    expect(await files()).toEqual({ names: ['game.html', 'loose.txt', 'sounds'], total: 3 });
  });
});

describe('the delete', () => {
  it('removes the whole folder of a trial and nothing beside it', async () => {
    writeFileSync(join(home, 'overdeck.db'), 'mine');
    await makeTrialFolder(folder);
    const mine = join(home, 'mine');
    mkdirSync(mine);
    writeFileSync(join(mine, 'kept'), '');
    symlinkSync(mine, join(folder, 'home', 'link'));
    await deleteTrialFolder(folder);
    expect(readdirSync(home).sort()).toEqual(['mine', 'overdeck.db']);
    expect(existsSync(join(mine, 'kept'))).toBe(true);
  });

  it('refuses a folder without a mark, and one with the mark of something else', async () => {
    mkdirSync(folder);
    writeFileSync(join(folder, 'photo.png'), '');
    await expect(deleteTrialFolder(folder)).rejects.toThrow('not a trial');
    writeFileSync(join(folder, 'trial.json'), '{"version":2}');
    await expect(deleteTrialFolder(folder)).rejects.toThrow('not a trial');
    expect(readdirSync(folder).sort()).toEqual(['photo.png', 'trial.json']);
  });

  it('refuses a folder behind a link, and a marked folder with another name', async () => {
    const real = join(home, 'real');
    await makeTrialFolder(real);
    symlinkSync(real, folder);
    await expect(deleteTrialFolder(folder)).rejects.toThrow('not a trial');
    await expect(deleteTrialFolder(real)).rejects.toThrow('not a trial');
    expect(existsSync(join(real, 'trial.json'))).toBe(true);
  });

  it('refuses while a program of the trial runs', async () => {
    await makeTrialFolder(folder);
    const child = spawn('sleep', ['60'], { env: { PATH: '/usr/bin:/bin', OVERDECK_TRIAL: folder } });
    try {
      await new Promise((resolve) => child.once('spawn', resolve));
      await expect(deleteTrialFolder(folder)).rejects.toThrow('still runs');
      expect(await readTrialMark(folder)).not.toBeNull();
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('is finished later when it was interrupted, and only for folders of exactly that name', async () => {
    const half = join(home, 'trial-deleting-1700000000000');
    mkdirSync(join(half, 'od'), { recursive: true });
    for (const name of ['trial-deleting-', 'trial-deleting-1x', 'my-trial-deleting-1']) mkdirSync(join(home, name));
    writeFileSync(join(home, 'trial-deleting-2'), 'a file');
    symlinkSync(join(home, 'trial-deleting-'), join(home, 'trial-deleting-3'));
    await makeTrialFolder(folder);
    await finishTrialDeletes(home);
    expect(readdirSync(home).sort()).toEqual(['my-trial-deleting-1', 'trial', 'trial-deleting-', 'trial-deleting-1x', 'trial-deleting-2', 'trial-deleting-3']);
    expect(await readTrialMark(folder)).not.toBeNull();
  });
});

it('the mark is replaced as a whole', async () => {
  const mark = await makeTrialFolder(folder);
  await writeTrialMark(folder, { ...mark, endedAt: 'now' });
  expect((await readTrialMark(folder))?.endedAt).toBe('now');
  expect(readdirSync(folder)).not.toContain('trial.json.new');
});
