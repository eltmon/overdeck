/**
 * PAN-2630/PAN-7056 (WI-4): `pan sync` (re)writes the pan/overdeck PATH
 * shim, then calls `ensurePanOnShellPath` and logs its result. Skipped
 * under `--dry-run`. A write failure never fails the sync.
 */
import { describe, expect, it, vi } from 'vitest';

import { syncPanCliShimStep } from '../../../src/cli/commands/sync.js';
import type { PanCliShimWriteResult } from '../../../src/lib/pan-cli-shim.js';
import type { PanShellPathResult } from '../../../src/lib/pan-shell-path.js';

describe('syncPanCliShimStep', () => {
  it('logs the shim line and the changed startup file on a successful write', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'written', dir: '/h/cli-bin' }));
    const ensurePath = vi.fn(async (): Promise<PanShellPathResult> => ({ status: 'added', files: ['/h/.bashrc'] }));

    await syncPanCliShimStep({ write, ensurePath, log });

    expect(ensurePath).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim → /h/cli-bin'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/h/.bashrc'));
  });

  it('never calls ensurePath and logs a warning for a missing CLI bundle', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'missing-bundle', bundle: '/r/dist/cli/index.js' }));
    const ensurePath = vi.fn();

    await syncPanCliShimStep({ write, ensurePath, log });

    expect(ensurePath).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim not written: CLI bundle missing at /r/dist/cli/index.js'));
  });

  it('never calls ensurePath and resolves without throwing on error', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'error', message: 'disk full' }));
    const ensurePath = vi.fn();

    await expect(syncPanCliShimStep({ write, ensurePath, log })).resolves.toBeUndefined();

    expect(ensurePath).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim not written: disk full'));
  });

  it('resolves and logs a warning when ensurePath rejects', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'written', dir: '/h/cli-bin' }));
    const ensurePath = vi.fn(async (): Promise<never> => { throw new Error('boom'); });

    await expect(syncPanCliShimStep({ write, ensurePath, log })).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim → /h/cli-bin'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});
