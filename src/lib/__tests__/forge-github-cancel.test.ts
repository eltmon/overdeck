/**
 * PAN-6070 review (CodeRabbit 4812740305): Overdeck never arms GitHub
 * auto-merge, but `cancelAutoMerge` still reads whether the PR merged, so a
 * polyrepo cleanup can tell a half-landed set. A failed read throws (the
 * door's "state could not be read" case is covered in merge-ops-polyrepo-door).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));

vi.mock('../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));

const { getForgeAdapter } = await import('../forge.js');
const PR = { forge: 'github' as const, url: 'https://github.com/org/plugins/pull/3', cwd: '/repos/myn/plugins' };

describe('GitHub cancelAutoMerge', () => {
  beforeEach(() => mocks.runGh.mockReset());

  it('reports merged for a PR GitHub says merged', async () => {
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-05T10:00:00Z' }) });
    await expect(getForgeAdapter('github').cancelAutoMerge(PR)).resolves.toBe('merged');
    expect(mocks.runGh.mock.calls[0]).toEqual([
      ['pr', 'view', 'https://github.com/org/plugins/pull/3', '--json', 'state,mergedAt'],
      { caller: 'merge', cwd: '/repos/myn/plugins', timeout: 30000 },
    ]);
  });

  it('reports not-armed for an open PR', async () => {
    mocks.runGh.mockResolvedValue({ stdout: JSON.stringify({ state: 'OPEN', mergedAt: null }) });
    await expect(getForgeAdapter('github').cancelAutoMerge(PR)).resolves.toBe('not-armed');
  });
});
