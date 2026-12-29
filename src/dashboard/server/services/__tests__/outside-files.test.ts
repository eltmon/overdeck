/** PAN-7858 WI-1: a file outside of the home folder and the projects opens only as a person allowed it. */
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { outsideRootId } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { listOutsideFolders, removeOutsideFolder } from '../../../../lib/overdeck/outside-folders.js';

const state = vi.hoisted(() => ({
  projectPath: '', overdeckHome: '', home: '',
  /** Folders that `stat` reports as the top of a mounted disk. */
  disks: new Set<string>(),
  /** Runs once, right before the next `open`: another process that acts between the check and the open. */
  beforeOpen: null as (() => Promise<void>) | null,
}));

vi.mock('../../../../lib/projects.js', () => ({
  listProjectsSync: () => [{ key: 'demo', config: { name: 'Demo', path: state.projectPath } }],
}));
vi.mock('../../../../lib/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/paths.js')>()),
  get OVERDECK_HOME() {
    return state.overdeckHome;
  },
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: async (path: string, options?: { bigint: true }) => {
      const stats = await actual.stat(path, options);
      if (state.disks.has(path)) Object.assign(stats, { dev: options?.bigint ? 987_654n : 987_654 });
      return stats;
    },
    open: async (path: string, flags?: number | string) => {
      const act = state.beforeOpen;
      state.beforeOpen = null;
      await act?.();
      return actual.open(path, flags);
    },
  };
});

type Service = typeof import('../outside-files.js');
let service: Service;
let root: string;
let outside: string;

async function file(path: string, text = 'text'): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

async function read(path: string): Promise<string> {
  const { handle } = await service.openOutsideFile(path);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/** The click on Open anyway, with what the page shows. */
async function allowOnce(path: string) {
  const shown = await service.describeOutsideFile(path);
  return service.allowFileOnce(shown.path, shown.identity ?? '');
}

async function allowParent(path: string) {
  const shown = await service.describeOutsideFile(path);
  return service.allowFolder(shown.path, shown.folder?.path ?? '');
}

const refused = { reason: 'not-allowed' };

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pan-7858-outside-')));
  outside = join(root, 'disk', 'notes');
  state.projectPath = join(root, 'project');
  state.overdeckHome = join(root, 'overdeck-home');
  state.home = join(root, 'people', 'me');
  state.disks.clear();
  state.beforeOpen = null;
  for (const folder of [state.projectPath, state.overdeckHome, state.home, outside]) await mkdir(folder, { recursive: true });
  vi.stubEnv('OVERDECK_HOME', state.overdeckHome);
  closeOverdeckDatabase();
  vi.resetModules();
  service = await import('../outside-files.js');
});

afterEach(async () => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('describeOutsideFile', () => {
  it('asks for an outside file, with its real path, its root and its folder', async () => {
    const target = await file(join(outside, 'a.md'));
    const link = join(state.home, 'link.md');
    await symlink(target, link);
    expect(await service.describeOutsideFile(link)).toEqual({
      state: 'ask', place: 'outside', path: target, rootId: outsideRootId(outside), name: 'a.md',
      identity: expect.stringMatching(/^\d+:\d+:\d+$/), folder: { path: outside, name: 'notes' },
    });
  });

  it('names the place of a file in a project, in OVERDECK_HOME and in the home folder, without a folder to allow', async () => {
    const places = await Promise.all([
      file(join(state.projectPath, 'a.md')), file(join(state.overdeckHome, 'a.md')), file(join(state.home, 'a.md')),
    ].map(async (path) => service.describeOutsideFile(await path)));
    expect(places.map(({ place, folder, noFolder }) => ({ place, folder, noFolder })))
      .toEqual([{ place: 'project' }, { place: 'project' }, { place: 'home' }]);
  });

  it('answers missing and not-a-file', async () => {
    expect(await service.describeOutsideFile(join(outside, 'no.md'))).toMatchObject({ state: 'missing', path: join(outside, 'no.md') });
    expect(await service.describeOutsideFile('a.md')).toMatchObject({ state: 'missing' });
    expect(await service.describeOutsideFile(outside)).toMatchObject({ state: 'not-a-file' });
  });

  it('offers no folder at the top of a disk or for a folder that holds the home folder', async () => {
    state.disks.add(join(root, 'disk'));
    const top = await service.describeOutsideFile(await file(join(root, 'disk', 'a.md')));
    expect(top).toMatchObject({ state: 'ask', noFolder: 'disk' });
    expect(top.folder).toBeUndefined();

    const beside = await service.describeOutsideFile(await file(join(root, 'people', 'a.md')));
    expect(beside).toMatchObject({ state: 'ask', noFolder: 'holds-home' });
    expect(beside.folder).toBeUndefined();

    await file(join(outside, 'a.md'));
    state.disks.clear();
    state.disks.add(outside);
    expect(await service.describeOutsideFile(join(outside, 'a.md'))).toMatchObject({ noFolder: 'disk' });
  });
});

describe('a yes for one file', () => {
  it('opens that file and no other', async () => {
    const target = await file(join(outside, 'a.md'), 'hello');
    const other = await file(join(outside, 'b.md'));
    await expect(read(target)).rejects.toMatchObject(refused);
    expect(await allowOnce(target)).toMatchObject({ ok: true, state: { state: 'allowed' } });
    expect(await read(target)).toBe('hello');
    await expect(read(other)).rejects.toMatchObject(refused);
  });

  it('stays after a write in place and ends when another file replaces it', async () => {
    const target = await file(join(outside, 'a.md'), 'one');
    await allowOnce(target);
    await appendFile(target, ' two');
    await writeFile(target, 'three');
    expect(await read(target)).toBe('three');

    await rename(await file(join(outside, 'new.md'), 'other'), target);
    await expect(read(target)).rejects.toMatchObject(refused);
    expect(await service.describeOutsideFile(target)).toMatchObject({ state: 'ask', replaced: true });
    await allowOnce(target);
    expect(await read(target)).toBe('other');
  });

  it('refuses a file that is exchanged between the check and the open', async () => {
    const target = await file(join(outside, 'a.md'));
    const other = await file(join(outside, 'b.md'), 'other');
    await allowOnce(target);
    state.beforeOpen = () => rename(other, target);
    await expect(read(target)).rejects.toMatchObject(refused);

    await allowOnce(target);
    state.beforeOpen = async () => {
      await rm(target);
      await symlink(await file(join(state.home, '.ssh', 'id_rsa')), target);
    };
    await expect(read(target)).rejects.toMatchObject(refused);
  });

  it('is refused when the page showed another identity or another path', async () => {
    const target = await file(join(outside, 'a.md'));
    const link = join(outside, 'link.md');
    await symlink(target, link);
    const { identity = '' } = await service.describeOutsideFile(target);
    expect(await service.allowFileOnce(target, '1:2:3')).toMatchObject({ ok: false, state: { state: 'ask' } });
    expect(await service.allowFileOnce(link, identity)).toMatchObject({ ok: false, state: { path: target } });
    await expect(read(target)).rejects.toMatchObject(refused);
  });

  it('works for a file of the home folder, which gets no folder permission', async () => {
    const target = await file(join(state.home, 'docs', 'a.md'), 'mine');
    expect(await service.allowFolder(target, dirname(target))).toMatchObject({ ok: false });
    await allowOnce(target);
    expect(await read(target)).toBe('mine');
  });
});

describe('an allowed folder', () => {
  it('opens each file below it, until it is removed', async () => {
    const target = await file(join(outside, 'a.md'));
    const below = await file(join(outside, 'deep', 'b.md'), 'below');
    const sibling = await file(join(root, 'disk', 'notes-2', 'c.md'));
    expect(await allowParent(target)).toMatchObject({ ok: true, state: { state: 'allowed' } });
    expect(await read(below)).toBe('below');
    await expect(read(sibling)).rejects.toMatchObject(refused);
    removeOutsideFolder(outside);
    await expect(read(below)).rejects.toMatchObject(refused);
  });

  it('refuses a link that leads out of it', async () => {
    await allowParent(await file(join(outside, 'a.md')));
    const link = join(outside, 'link.md');
    await symlink(await file(join(root, 'disk', 'other', 'b.md')), link);
    await expect(service.openOutsideFile(link)).rejects.toMatchObject(refused);
  });

  it('refuses when a folder above the file is swapped for a link before the open', async () => {
    const target = await file(join(outside, 'deep', 'a.md'));
    await allowParent(await file(join(outside, 'top.md')));
    const other = dirname(await file(join(root, 'disk', 'other', 'a.md'), 'other'));
    state.beforeOpen = async () => {
      await rename(join(outside, 'deep'), join(outside, 'moved'));
      await symlink(other, join(outside, 'deep'));
    };
    await expect(read(target)).rejects.toMatchObject(refused);
  });

  it('is refused when the page showed another folder, or a whole disk', async () => {
    const target = await file(join(outside, 'a.md'));
    expect(await service.allowFolder(target, join(root, 'disk'))).toMatchObject({ ok: false });
    state.disks.add(outside);
    expect(await service.allowFolder(target, outside)).toMatchObject({ ok: false });
    expect(listOutsideFolders()).toEqual([]);
  });
});

describe('protected files', () => {
  it('are refused for a yes and below an allowed folder', async () => {
    await allowParent(await file(join(outside, 'a.md')));
    const paths = [
      join(outside, '.ssh', 'config'), join(outside, '.gnupg', 'a.txt'), join(outside, 'copy', 'me', '.aws', 'config'),
      join(outside, '.env'), join(outside, 'auth.json'), join(outside, 'server.pem'), join(state.overdeckHome, 'credentials', 'a.txt'),
    ];
    for (const path of paths) await file(path);
    if (process.platform === 'linux') paths.push('/proc/self/environ');
    for (const path of paths) {
      expect(await service.describeOutsideFile(path), path).toMatchObject({ state: 'protected' });
      expect(await allowOnce(path), path).toMatchObject({ ok: false, state: { state: 'protected' } });
      await expect(service.openOutsideFile(path), path).rejects.toMatchObject(refused);
    }
  });

  it('are found behind a link with a harmless name', async () => {
    await allowParent(await file(join(outside, 'a.md')));
    await symlink(await file(join(outside, '.ssh', 'id_rsa')), join(outside, 'notes.md'));
    expect(await service.describeOutsideFile(join(outside, 'notes.md'))).toMatchObject({ state: 'protected' });
    await expect(read(join(outside, 'notes.md'))).rejects.toMatchObject(refused);
  });
});

describe('openOutsideFile', () => {
  it('forgets a yes and keeps an allowed folder after a restart', async () => {
    const once = await file(join(outside, 'a.md'));
    const byFolder = await file(join(root, 'disk', 'kept', 'b.md'), 'kept');
    await allowOnce(once);
    await allowParent(byFolder);
    expect(await read(once)).toBe('text');
    vi.resetModules();
    service = await import('../outside-files.js');
    await expect(read(once)).rejects.toMatchObject(refused);
    expect(await read(byFolder)).toBe('kept');
  });

  it('rejects a FIFO without waiting for a writer, and closes its handle', async () => {
    if (process.platform === 'win32') return;
    await allowParent(await file(join(outside, 'a.md')));
    const pipe = join(outside, 'pipe');
    await promisify(execFile)('mkfifo', [pipe]);
    await expect(service.openOutsideFile(pipe)).rejects.toMatchObject({ reason: 'not-a-file' });
    if (process.platform !== 'linux') return;
    const links = await Promise.all((await readdir('/proc/self/fd')).map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')));
    expect(links).not.toContain(pipe);
  });

  it('says when the file is gone', async () => {
    await expect(service.openOutsideFile(join(outside, 'no.md'))).rejects.toMatchObject({ reason: 'missing' });
  });
});

describe('outsidePath', () => {
  it('joins one file name to the folder and refuses everything else', () => {
    const rootId = outsideRootId('/mnt/a b');
    expect(service.outsidePath(rootId, 'x.md')).toBe(join('/mnt/a b', 'x.md'));
    for (const name of ['', '.', '..', '../x.md', 'a/x.md', 'a\\x.md', 'x\0.md']) expect(service.outsidePath(rootId, name)).toBeNull();
    for (const bad of ['project:demo', 'outside:', 'outside:%', outsideRootId('relative')]) {
      expect(service.outsidePath(bad, 'x.md')).toBeNull();
    }
    expect(basename(rootId)).not.toContain('/');
  });
});
