/** PAN-6891 WI-3: which install a floor selects, and which one gets updated. Every seam is injected. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { findInstallMeeting, pickUpdateTarget, updateCommandOf } from '../../../../src/lib/fleet/harness-installs.js';
import type { HarnessUpdatePlan } from '../../../../src/lib/fleet/harness-update-plan.js';

const FLOOR = '0.177.1';

const versions = (map: Record<string, string | null>) => vi.fn(async (path: string) => map[path] ?? null);

function plan(overrides: Partial<HarnessUpdatePlan> = {}): HarnessUpdatePlan {
  return { argv: null, display: 'brew upgrade codex', reason: 'installed with Homebrew', npmPackage: null, ...overrides };
}

describe('findInstallMeeting (D3, D4)', () => {
  it.each([
    ['meets the minimum', '0.177.1'],
    ['is newer than the minimum', '0.179.0'],
    ['is a newer prerelease', '0.180.0-alpha.1'],
    ['has an unreadable version', null],
  ])('returns the first install without listing others when it %s', async (_label, version) => {
    const listInstalls = vi.fn(async () => ['/a/codex', '/b/codex']);
    const readVersion = versions({ '/a/codex': version, '/b/codex': '0.200.0' });

    const result = await findInstallMeeting('/a/codex', FLOOR, listInstalls, readVersion);

    expect(result).toEqual({ install: { path: '/a/codex', version }, checked: [{ path: '/a/codex', version }] });
    expect(listInstalls).not.toHaveBeenCalled();
    expect(readVersion).toHaveBeenCalledTimes(1);
  });

  it('returns the next install in search order that meets the minimum', async () => {
    const readVersion = versions({ '/a/codex': '0.157.1', '/b/codex': '0.160.0', '/c/codex': '0.179.0', '/d/codex': '0.200.0' });

    const result = await findInstallMeeting('/a/codex', FLOOR, async () => ['/a/codex', '/b/codex', '/c/codex', '/d/codex'], readVersion);

    expect(result.install).toEqual({ path: '/c/codex', version: '0.179.0' });
    expect(result.checked.map(({ path }) => path)).toEqual(['/a/codex', '/b/codex', '/c/codex']);
    expect(readVersion.mock.calls.map(([path]) => path)).toEqual(['/a/codex', '/b/codex', '/c/codex']);
  });

  it('never selects a later install whose version is unreadable', async () => {
    const result = await findInstallMeeting('/a/codex', FLOOR, async () => ['/a/codex', '/b/codex'], versions({ '/a/codex': '0.157.1' }));

    expect(result).toEqual({
      install: null,
      checked: [{ path: '/a/codex', version: '0.157.1' }, { path: '/b/codex', version: null }],
    });
  });
});

describe('pickUpdateTarget (D5)', () => {
  const runnable = (path: string) => plan({ argv: [path, 'update'], display: 'codex update', reason: null });

  it('takes the first install in search order whose plan has an argv', async () => {
    const planFor = vi.fn(async (path: string) => (path === '/a/codex' ? plan() : runnable(path)));

    const { target, plan: chosen } = await pickUpdateTarget('codex', [
      { path: '/a/codex', version: '0.157.1' },
      { path: '/b/codex', version: null },
      { path: '/c/codex', version: '0.160.0' },
      { path: '/d/codex', version: '0.161.0' },
    ], planFor);

    expect(target.path).toBe('/c/codex');
    expect(chosen.argv).toEqual(['/c/codex', 'update']);
    expect(planFor.mock.calls.map(([path]) => path)).toEqual(['/a/codex', '/c/codex']);
  });

  it('falls back to the first install when no plan has an argv', async () => {
    const result = await pickUpdateTarget('codex', [
      { path: '/a/codex', version: '0.157.1' },
      { path: '/b/codex', version: '0.160.0' },
    ], async (path) => plan({ display: `update ${path}` }));

    expect(result).toEqual({ target: { path: '/a/codex', version: '0.157.1' }, plan: plan({ display: 'update /a/codex' }) });
  });

  it('builds the plan of a standalone install from the declared capabilities', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pan-6891-installs-'));
    try {
      const path = join(dir, 'codex');
      await writeFile(path, '');
      const result = await pickUpdateTarget('codex', [{ path, version: '0.157.1' }]);
      expect(result.plan.argv).toEqual([path, 'update']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('updateCommandOf (D7)', () => {
  it('joins the argv of a runnable plan and shows the display command otherwise', () => {
    expect(updateCommandOf(plan({ argv: ['/a/codex', 'update'], display: 'codex update' }))).toBe('/a/codex update');
    expect(updateCommandOf(plan())).toBe('brew upgrade codex');
  });
});
