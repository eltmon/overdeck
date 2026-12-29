/** PAN-7858 WI-2: explorerReadFile reads an outside file that a person allowed; every other method refuses its root. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WS_METHODS, outsideRootId } from '@overdeck/contracts';
import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../../../../lib/overdeck/infra.js';
import { explorerRpcHandlers } from '../../../ws-rpc-explorer.js';
import { allowFileOnce, allowFolder, describeOutsideFile } from '../../outside-files.js';
import { resolveExplorerRoot } from '../roots.js';

let home: string;
let dir: string;
let rootId: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-7858-home-'));
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-7858-read-')));
  rootId = outsideRootId(dir);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  await writeFile(join(dir, 'a.txt'), 'hello\n');
  await writeFile(join(dir, 'b.txt'), 'other\n');
});

afterEach(async () => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
});

const read = (path: string, ref?: string) =>
  Effect.runPromise(explorerRpcHandlers[WS_METHODS.explorerReadFile]({ rootId, path, ...(ref ? { ref } : {}) }) as Effect.Effect<unknown, unknown>);

async function allowOnce(name: string) {
  const shown = await describeOutsideFile(join(dir, name));
  expect(await allowFileOnce(shown.path, shown.identity ?? '')).toMatchObject({ ok: true });
}

describe('explorerReadFile on an outside: root', () => {
  it('refuses without a permission, then reads that one file as read-only', async () => {
    await expect(read('a.txt')).rejects.toMatchObject({ code: 'OUTSIDE_NOT_ALLOWED' });
    await allowOnce('a.txt');
    expect(await read('a.txt')).toMatchObject({ kind: 'text', text: 'hello\n', size: 6, writable: false });
    await expect(read('b.txt')).rejects.toMatchObject({ code: 'OUTSIDE_NOT_ALLOWED' });
  });

  it('refuses a committed version, a missing file and a path that is not one file name', async () => {
    await allowOnce('a.txt');
    await expect(read('a.txt', 'HEAD')).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    await expect(read('no.txt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const path of ['', '..', '../a.txt', 'sub/a.txt']) await expect(read(path)).rejects.toMatchObject({ code: 'PATH_OUTSIDE_ROOT' });
  });

  it('is the only method that takes the root of an allowed folder', async () => {
    await mkdir(join(dir, 'sub'));
    const shown = await describeOutsideFile(join(dir, 'a.txt'));
    expect(await allowFolder(shown.path, dir)).toMatchObject({ ok: true });
    expect(await read('b.txt')).toMatchObject({ text: 'other\n' });

    await expect(resolveExplorerRoot(rootId)).rejects.toMatchObject({ code: 'ROOT_NOT_FOUND' });
    const inputs = {
      explorerListDir: { path: '' },
      explorerWriteFile: { path: 'a.txt', text: 'x', expectedSignature: 's' },
      explorerCreate: { path: 'c.txt', kind: 'file' },
      explorerRename: { from: 'a.txt', to: 'c.txt' },
      explorerCopy: { from: 'a.txt', to: 'c.txt' },
      explorerDelete: { paths: ['a.txt'] },
      explorerRestore: { trashId: 't' },
      explorerGitStatus: {},
      explorerGitStage: { paths: ['a.txt'], action: 'stage' },
      explorerSearchFiles: { query: 'a' },
      explorerSearchContent: { query: 'a' },
      explorerCodeLink: { path: 'a.txt' },
    } as const;
    for (const [method, input] of Object.entries(inputs)) {
      const handler = explorerRpcHandlers[WS_METHODS[method as keyof typeof inputs]] as unknown as (value: unknown) => Effect.Effect<unknown, unknown>;
      await expect(Effect.runPromise(handler({ rootId, ...input })), method).rejects.toMatchObject({ code: 'ROOT_NOT_FOUND' });
    }
    const watch = explorerRpcHandlers[WS_METHODS.explorerWatch]({ rootId } as never) as Stream.Stream<unknown, unknown>;
    await expect(Effect.runPromise(Stream.runCollect(watch))).rejects.toMatchObject({ code: 'ROOT_NOT_FOUND' });
  });
});
