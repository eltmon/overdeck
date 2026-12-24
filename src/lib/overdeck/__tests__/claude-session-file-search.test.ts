/** PAN-7176: session file lookups by id share one listing of the project dirs. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ dirs: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: (dir: string) => { reads.dirs.push(dir); return actual.readdir(dir); } };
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

  it('finds a new transcript of an id nobody asked for before', async () => {
    expect(await find('other')).toBeNull();
    vi.advanceTimersByTime(2_000);
    const fresh = write('-a', 'fresh');
    expect(await find('fresh')).toBe(fresh);
  });

  it('skips a dangling link for a real file, and keeps a link without one as a miss', async () => {
    symlinkSync(join(home, 'gone.jsonl'), join(root, '-a', 'moved.jsonl'));
    symlinkSync(join(home, 'gone.jsonl'), join(root, '-a', 'dangling.jsonl'));
    const moved = write('-b', 'moved');

    expect(await find('moved')).toBe(moved);
    expect(await find('dangling')).toBeNull();
    vi.advanceTimersByTime(30_000);
    expect(await find('dangling')).toBeNull();
    expect(reads.dirs).toHaveLength(ONE_LISTING);
  });
});
