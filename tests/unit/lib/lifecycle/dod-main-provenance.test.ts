/**
 * PAN-6591: confirmMainPushProvenance accepts a first-parent candidate
 * without a GitHub call, and gates an off-first-parent candidate on a
 * `push` run of it on `main`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushLedgerWrites } from '../../../../src/lib/github-quota/ledger.js';
import {
  confirmMainPushProvenance,
  countMainPushRuns,
  defaultMainProvenanceDeps,
  type MainProvenanceDeps,
} from '../../../../src/lib/lifecycle/dod-main-provenance.js';
import type { LifecycleContext } from '../../../../src/lib/lifecycle/types.js';

const issueId = 'PAN-6591';

describe('confirmMainPushProvenance', () => {
  const ctx: LifecycleContext = { issueId, projectPath: '/repo/overdeck' };

  it('returns true for a sha on the first-parent list, without calling countMainPushRuns', async () => {
    const countMainPushRunsFn = vi.fn().mockResolvedValue(0);
    const deps: MainProvenanceDeps = {
      readFirstParentCommits: async () => ['firstparentsha'],
      countMainPushRuns: countMainPushRunsFn,
    };

    await expect(confirmMainPushProvenance(ctx, 'mergecommit', 'firstparentsha', deps)).resolves.toBe(true);
    expect(countMainPushRunsFn).toHaveBeenCalledTimes(0);
  });

  it('returns true for an off-first-parent sha when countMainPushRuns resolves > 0', async () => {
    const deps: MainProvenanceDeps = {
      readFirstParentCommits: async () => ['firstparentsha'],
      countMainPushRuns: async () => 2,
    };

    await expect(confirmMainPushProvenance(ctx, 'mergecommit', 'secondparentsha', deps)).resolves.toBe(true);
  });

  it('returns false for an off-first-parent sha when countMainPushRuns resolves 0', async () => {
    const deps: MainProvenanceDeps = {
      readFirstParentCommits: async () => ['firstparentsha'],
      countMainPushRuns: async () => 0,
    };

    await expect(confirmMainPushProvenance(ctx, 'mergecommit', 'secondparentsha', deps)).resolves.toBe(false);
  });
});

describe('defaultMainProvenanceDeps.countMainPushRuns', () => {
  it('returns 0 for a ctx without github', async () => {
    const ctx: LifecycleContext = { issueId, projectPath: '/repo/overdeck' };
    await expect(defaultMainProvenanceDeps.countMainPushRuns(ctx, 'abc123')).resolves.toBe(0);
  });
});

describe('countMainPushRuns', () => {
  let home: string;
  const originalHome = process.env.OVERDECK_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6591-main-provenance-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(async () => {
    await flushLedgerWrites();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('requests push runs on main for the sha and returns total_count', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '{"total_count":3}' });

    await expect(countMainPushRuns('eltmon', 'overdeck', 'abc123', exec)).resolves.toBe(3);

    const [args] = exec.mock.calls[0] as [string[]];
    expect(args).toContain('repos/eltmon/overdeck/actions/runs?head_sha=abc123&branch=main&event=push&per_page=1');
  });
});
