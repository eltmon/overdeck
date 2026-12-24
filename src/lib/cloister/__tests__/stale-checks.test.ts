import { describe, expect, it, vi } from 'vitest';
import { checkOverlap, readStaleChecks, type StaleChecksInput } from '../stale-checks.js';

const FE = 'src/dashboard/frontend/src/';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const CI_AT = '2026-12-24T07:47:48Z';
const input: StaleChecksInput = { owner: 'o', repo: 'r', number: 7257, headSha: HEAD, targetBranch: 'main' };

describe('checkOverlap (PAN-7238)', () => {
  it('names a file both changed', () => {
    expect(checkOverlap(['src/a.ts', 'src/b.ts'], ['src/b.ts'])).toBe('src/b.ts');
  });

  // #7257 and #7242 shared no file and were green alone, red together.
  it('names the frontend when both touch it without sharing a file', () => {
    expect(checkOverlap([`${FE}A.tsx`], [`${FE}B.tsx`])).toBe(FE);
  });

  it('finds nothing between a server change and a frontend change', () => {
    expect(checkOverlap(['src/lib/a.ts'], [`${FE}B.tsx`])).toBeNull();
  });

  it.each(['.pan/orders/x.md', 'docs/MERGE-WORKFLOW.md', 'changelog.d/PAN-1.md', 'features/browser.mdx', 'scripts/frontend-test-subset.txt'])(
    'does not count %s, which no check of the other pull request depends on',
    (file) => expect(checkOverlap([file], [file])).toBeNull(),
  );
});

/** A fake of the four GitHub reads, by path. */
function api(options: {
  runs?: Array<{ workflow_id: number; created_at: string }>;
  behind?: string[];
  pr?: string[];
  baseAtChecks?: string | null;
}) {
  return vi.fn(async (path: string) => {
    if (path.includes('/actions/runs')) return { workflow_runs: options.runs ?? [{ workflow_id: 1, created_at: CI_AT }] };
    if (path.includes('/commits?')) return options.baseAtChecks === null ? [] : [{ sha: options.baseAtChecks ?? BASE }];
    if (path.includes(`/compare/${HEAD}...main`)) return { total_commits: (options.behind ?? []).length, files: [] };
    if (path.includes('/compare/')) return { total_commits: 1, files: (options.behind ?? []).map((filename) => ({ filename })) };
    if (path.includes('/pulls/7257/files')) return (options.pr ?? []).map((filename) => ({ filename }));
    throw new Error(`unexpected read ${path}`);
  });
}
const read = (get: ReturnType<typeof api>) => readStaleChecks(input, { get: get as never, getAll: get as never });

describe('readStaleChecks (PAN-7238)', () => {
  it('is stale when main changed the same area after the checks started', async () => {
    const get = api({ behind: [`${FE}Bar.tsx`], pr: [`${FE}Notices.tsx`] });
    expect(await read(get)).toEqual({ overlap: FE, files: [`${FE}Notices.tsx`] });
  });

  it('compares from the main the checks ran on, read at the time the run was created', async () => {
    const get = api({ behind: ['src/a.ts'], pr: ['src/a.ts'] });
    await read(get);
    const paths = get.mock.calls.map(([path]) => path);
    expect(paths).toContainEqual(expect.stringContaining(`until=${encodeURIComponent(CI_AT)}`));
    expect(paths).toContainEqual(expect.stringContaining(`/compare/${BASE}...main`));
  });

  it('uses the newest run of each workflow, and the oldest of those', async () => {
    const get = api({
      behind: ['src/a.ts'], pr: ['src/a.ts'],
      runs: [
        { workflow_id: 1, created_at: '2026-12-24T01:00:00Z' },
        { workflow_id: 1, created_at: '2026-12-24T03:00:00Z' },
        { workflow_id: 2, created_at: '2026-12-24T04:00:00Z' },
      ],
    });
    await read(get);
    expect(get.mock.calls.map(([path]) => path)).toContainEqual(expect.stringContaining(`until=${encodeURIComponent('2026-12-24T03:00:00Z')}`));
  });

  it('is fresh when main changed something else', async () => {
    expect((await read(api({ behind: ['src/lib/x.ts'], pr: [`${FE}A.tsx`] }))).overlap).toBeNull();
  });

  it('is fresh when the head already contains main, and reads nothing more', async () => {
    const get = api({ behind: [], pr: ['src/a.ts'] });
    expect((await read(get)).overlap).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('is fresh when no workflow ran on the head: there is no check to repeat', async () => {
    expect((await read(api({ runs: [], behind: ['src/a.ts'], pr: ['src/a.ts'] }))).overlap).toBeNull();
  });

  // GitHub lists at most 300 files of a comparison, so a full list may hide the shared one.
  it('is stale when main changed more files than GitHub lists', async () => {
    const behind = Array.from({ length: 300 }, (_, i) => `src/lib/f${i}.ts`);
    expect((await read(api({ behind, pr: ['src/other.ts'] }))).overlap).toBe('more files than GitHub lists');
  });

  it('throws when a read fails, so no caller takes it for fresh', async () => {
    const get = vi.fn(async () => { throw new Error('GitHub API GET failed: 502'); });
    await expect(read(get as never)).rejects.toThrow('502');
  });
});
