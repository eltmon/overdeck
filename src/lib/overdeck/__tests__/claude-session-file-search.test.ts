/** PAN-7176: session file lookups by id share one listing of the project dirs. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ dirs: [] as string[], afterRead: null as ((dir: string) => void) | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: async (dir: string) => {
    reads.dirs.push(dir);
    const names = await actual.readdir(dir);
    reads.afterRead?.(dir);
    return names;
  } };
});

let home: string;
let root: string;
let previousHome: string | undefined;
let find: (id: string) => Promise<string | null>;

function write(project: string, id: string): string {
  mkdirSync(join(root, project), { recursive: true });
  const path = join(root, project, `${id}.jsonl`);
  writeFileSync(path, '{}\n', 'utf8');
  return path;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-24T00:00:00.000Z') });
  previousHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-7176-session-files-'));
  process.env.HOME = home;
  root = join(home, '.claude', 'projects');
  for (const project of ['-a', '-b', '-c']) mkdirSync(join(root, project), { recursive: true });
  vi.resetModules();
  find = (await import('../claude-session-file-search.js')).findClaudeSessionFileById;
  reads.dirs.length = 0;
  reads.afterRead = null;
});

afterEach(() => {
  vi.useRealTimers();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

/** The root plus three project dirs. */
const ONE_LISTING = 4;

describe('findClaudeSessionFileById', () => {
  it('reads each project dir once for 100 missing ids, and once more when their misses expire', async () => {
    const present = write('-b', 'present');
    const ids = Array.from({ length: 100 }, (_, i) => `missing-${i}`);

    expect(await Promise.all([...ids, 'present'].map(find))).toEqual([...ids.map(() => null), present]);
    expect(reads.dirs).toHaveLength(ONE_LISTING);

    vi.advanceTimersByTime(59_000);
    expect(await find('missing-1')).toBeNull();
    expect(reads.dirs).toHaveLength(ONE_LISTING);

    vi.advanceTimersByTime(2_000);
    for (const id of ids) {
      expect(await find(id)).toBeNull();
      vi.advanceTimersByTime(100);
    }
    expect(reads.dirs).toHaveLength(2 * ONE_LISTING);
  });

  it('finds a transcript that appears after a miss, at the latest when the miss expires', async () => {
    expect(await find('late')).toBeNull();
    const late = write('-c', 'late');
    vi.advanceTimersByTime(60_000);
    expect(await find('late')).toBe(late);
  });

  it('finds a transcript created right after a listing', async () => {
    expect(await find('other')).toBeNull();
    const fresh = write('-a', 'fresh');
    expect(await find('fresh')).toBe(fresh);
  });

  it('finds a transcript created while a listing runs, after its folder was read', async () => {
    let asked: Promise<string | null> | null = null;
    let path = '';
    reads.afterRead = (dir) => {
      if (asked || dir !== join(root, '-a')) return;
      path = write('-a', 'during');
      asked = find('during');
    };
    expect(await find('other')).toBeNull();
    expect(asked).not.toBeNull();
    expect(await asked).toBe(path);
    expect(reads.dirs).toHaveLength(2 * ONE_LISTING);
  });

  it('finds a transcript that just moved to another project dir', async () => {
    const before = write('-a', 'moving');
    expect(await find('moving')).toBe(before);
    rmSync(before);
    const after = write('-c', 'moving');
    expect(await find('moving')).toBe(after);
  });

  it('reads the projects of the current home, also while another listing runs', async () => {
    const first = find('other');
    const second = mkdtempSync(join(tmpdir(), 'pan-7176-session-files-second-'));
    try {
      process.env.HOME = second;
      root = join(second, '.claude', 'projects');
      const there = write('-z', 'there');
      expect(await find('there')).toBe(there);
      expect(await first).toBeNull();
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
  });

  it('lists again after a listing that failed', async () => {
    rmSync(root, { recursive: true });
    expect(await find('a')).toBeNull();
    const later = write('-a', 'b');
    expect(await find('b')).toBe(later);
  });

  it('skips a dangling link for a real file, and keeps a link without one as a miss', async () => {
    symlinkSync(join(home, 'gone.jsonl'), join(root, '-a', 'moved.jsonl'));
    symlinkSync(join(home, 'gone.jsonl'), join(root, '-a', 'dangling.jsonl'));
    const moved = write('-b', 'moved');

    expect(await find('moved')).toBe(moved);
    expect(await find('dangling')).toBeNull();
    reads.dirs.length = 0;
    vi.advanceTimersByTime(30_000);
    expect(await find('dangling')).toBeNull();
    expect(reads.dirs).toEqual([]);
  });
});
