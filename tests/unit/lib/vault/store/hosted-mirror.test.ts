/** The local mirror of the hosted refs while another process replaces it (PAN-8215 WI-2). */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedMirror, type MirrorValue } from '../../../../../src/lib/vault/store/hosted-mirror.js';

type Operation = 'mkdir' | 'writeFile' | 'rename' | 'rm' | 'readFile';
type Hook = (moment: 'before' | 'after', operation: Operation, path: string) => Promise<void> | void;

/** Called around each file operation, but not around those that it makes itself. */
const files = vi.hoisted(() => ({ hook: null as Hook | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const call = async (...args: Parameters<Hook>) => {
    const { hook } = files;
    if (hook === null) return;
    files.hook = null;
    try {
      await hook(...args);
    } finally {
      files.hook = hook;
    }
  };
  const watched = (operation: Operation) => async (path: string, ...rest: unknown[]) => {
    await call('before', operation, path);
    try {
      return await (real[operation] as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    } finally {
      await call('after', operation, path);
    }
  };
  return { ...real, mkdir: watched('mkdir'), writeFile: watched('writeFile'), rename: watched('rename'), rm: watched('rm'), readFile: watched('readFile') };
});

type Refs = Record<string, string>;
const OLD: Refs = { 'h/header': 'old header', 'r/1': 'old 1', 'r/2': 'old 2' };
const NEW: Refs = { 'h/header': 'new header', 'r/2': 'new 2', 'r/3': 'new 3' };
const NAMES = [...new Set([...Object.keys(OLD), ...Object.keys(NEW)])].sort();
const valuesOf = (refs: Refs): MirrorValue[] => Object.entries(refs).map(([name, value]) => ({ name, value: Buffer.from(value) }));
const stateFor = (refs: string, seq = 3) => ({ githubId: 1, vaultId: 'v', seq, refs });

let root: string;
let writer: HostedMirror;
let reader: HostedMirror;

const fill = async (mirror: HostedMirror, refs: Refs): Promise<string> => {
  const folder = await mirror.startNext();
  for (const value of valuesOf(refs)) await mirror.writeRefs(folder, [value]);
  return folder;
};
const replace = async (mirror: HostedMirror, refs: Refs): Promise<void> => mirror.finishNext(stateFor(await fill(mirror, refs)));
/** What `readRef` answers for every name of both sets. */
async function readAll(mirror: HostedMirror): Promise<Refs> {
  const refs: Refs = {};
  for (const name of NAMES) {
    const ref = await mirror.readRef(name);
    if (ref !== null) refs[name] = Buffer.from(ref.value).toString();
  }
  return refs;
}
const folders = () => readdirSync(root).filter((entry) => entry.startsWith('refs'));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'pan-hosted-mirror-'));
  writer = new HostedMirror(root);
  reader = new HostedMirror(root);
  await replace(writer, OLD);
});
afterEach(() => {
  files.hook = null;
  rmSync(root, { recursive: true, force: true });
});

describe('the replacement of the mirror', () => {
  it('at each file operation of a replacement, a second reader sees all old or all new refs', async () => {
    const versions = async (refs: Refs) => {
      const other = mkdtempSync(join(tmpdir(), 'pan-hosted-mirror-'));
      const mirror = new HostedMirror(other);
      await replace(mirror, refs);
      const listed = await mirror.listRefs('');
      rmSync(other, { recursive: true, force: true });
      return listed;
    };
    const [oldList, newList] = [await versions(OLD), await versions(NEW)];
    const seen: string[] = [];
    const operations = new Set<string>();
    files.hook = async (moment, operation) => {
      operations.add(`${moment} ${operation}`);
      const [read, listed] = [await readAll(reader), await reader.listRefs('')];
      const which = read['h/header'] === OLD['h/header'] ? 'old' : 'new';
      expect(read).toEqual(which === 'old' ? OLD : NEW);
      expect(listed).toEqual(which === 'old' ? oldList : newList);
      seen.push(which);
    };
    await replace(writer, NEW);
    files.hook = null;

    expect([...operations]).toEqual(expect.arrayContaining(['before rename', 'after rename', 'before rm', 'after rm']));
    // Old until the one switch, then new.
    expect(seen.join(' ')).toMatch(/^(old )+(new )*new$/);
    expect(await readAll(reader)).toEqual(NEW);
    expect(folders()).toHaveLength(1);
  });

  it('a list that a replacement overtakes is the whole new one', async () => {
    let overtaken = false;
    files.hook = async (moment, operation, path) => {
      if (overtaken || moment !== 'after' || operation !== 'readFile' || path.endsWith('state.json')) return;
      overtaken = true;
      await replace(writer, NEW);
    };
    const listed = await reader.listRefs('');
    files.hook = null;
    expect(overtaken).toBe(true);
    expect(listed.map(({ name }) => name)).toEqual(Object.keys(NEW));
    expect(listed).toEqual(await reader.listRefs(''));
  });

  it('a read that a replacement overtakes answers from the new refs', async () => {
    for (const [name, expected] of [['r/3', 'new 3'], ['r/1', undefined]] as const) {
      await replace(writer, OLD);
      let overtaken = false;
      files.hook = async (moment, operation, path) => {
        if (overtaken || moment !== 'before' || operation !== 'readFile' || path.endsWith('state.json')) return;
        overtaken = true;
        await replace(writer, NEW);
      };
      const ref = await reader.readRef(name);
      files.hook = null;
      expect(overtaken).toBe(true);
      expect(ref === null ? undefined : Buffer.from(ref.value).toString()).toBe(expected);
    }
  });

  it('a replacement that stops before its state is written keeps the old refs, and the next one removes its folder', async () => {
    const left = await fill(writer, NEW);
    // What a version before PAN-8215 left.
    for (const old of ['refs', 'refs.next']) mkdirSync(join(root, old, 'r'), { recursive: true });
    expect(await readAll(reader)).toEqual(OLD);
    expect(existsSync(join(root, left))).toBe(true);

    const next = await fill(reader, NEW);
    expect(await readAll(writer)).toEqual(OLD);
    expect(folders()).toHaveLength(2);
    await reader.finishNext(stateFor(next));
    expect(folders()).toEqual([next]);
    expect(await readAll(writer)).toEqual(NEW);
  });

  it('succeeds when the old folder cannot be deleted, and the next one tries again', async () => {
    const next = await fill(writer, NEW);
    files.hook = (moment, operation) => {
      if (moment === 'before' && operation === 'rm') throw new Error('EBUSY');
    };
    await writer.finishNext(stateFor(next));
    files.hook = null;
    expect(await readAll(reader)).toEqual(NEW);
    expect(folders()).toHaveLength(2);
    await replace(writer, OLD);
    expect(folders()).toHaveLength(1);
  });
});

describe('the state of the mirror', () => {
  it('is unusable without a header, unless nobody has set up the vault', async () => {
    const folder = await writer.startNext();
    await writer.finishNext(stateFor(folder, 0));
    expect(await reader.readState()).toEqual(stateFor(folder, 0));
    await writer.writeState(stateFor(folder, 5));
    expect(await reader.readState()).toBeNull();
    await writer.writeRefs(folder, valuesOf(NEW));
    expect(await reader.readState()).toEqual(stateFor(folder, 5));
  });

  it.each([undefined, 'refs', 'refs.next', '../refs-00000000-0000-4000-8000-000000000000', `refs-${'0'.repeat(36)}/..`])('is unusable with the folder %s', async (refs) => {
    writeFileSync(join(root, 'state.json'), JSON.stringify({ ...stateFor(''), refs }));
    expect(await reader.readState()).toBeNull();
    expect(await readAll(reader)).toEqual({});
    expect(await reader.listRefs('')).toEqual([]);
  });
});
