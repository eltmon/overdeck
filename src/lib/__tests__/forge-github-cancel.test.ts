/**
 * PAN-6070 review (CodeRabbit 4812740305): Overdeck never arms GitHub
 * auto-merge, but `cancelAutoMerge` still reads whether the PR merged, so a
 * polyrepo cleanup can tell a half-landed set. A failed read throws (the
 * door's "state could not be read" case is covered in merge-ops-polyrepo-door).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ exec: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const exec = vi.fn();
  (exec as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = mocks.exec;
  return { ...actual, exec };
});

const { getForgeAdapter } = await import('../forge.js');
const PR = { forge: 'github' as const, url: 'https://github.com/org/plugins/pull/3', cwd: '/repos/myn/plugins' };

describe('GitHub cancelAutoMerge', () => {
  beforeEach(() => mocks.exec.mockReset());

  it('reports merged for a PR GitHub says merged', async () => {
    mocks.exec.mockResolvedValue({ stdout: JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-05T10:00:00Z' }), stderr: '' });
    await expect(getForgeAdapter('github').cancelAutoMerge(PR)).resolves.toBe('merged');
    expect(mocks.exec.mock.calls[0]![0]).toBe('gh pr view https://github.com/org/plugins/pull/3 --json state,mergedAt');
  });

  it('reports not-armed for an open PR', async () => {
    mocks.exec.mockResolvedValue({ stdout: JSON.stringify({ state: 'OPEN', mergedAt: null }), stderr: '' });
    await expect(getForgeAdapter('github').cancelAutoMerge(PR)).resolves.toBe('not-armed');
  });
});
