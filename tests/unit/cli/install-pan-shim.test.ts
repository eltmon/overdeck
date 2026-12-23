/**
 * PAN-2630/PAN-7056 (WI-3): `pan install` writes the pan/overdeck PATH shim,
 * then calls `ensurePanOnShellPath` and logs its result through
 * `logPanShellPath`.
 */
import { describe, expect, it, vi } from 'vitest';

import { installPanCliShimStep } from '../../../src/cli/commands/install.js';
import type { PanCliShimWriteResult } from '../../../src/lib/pan-cli-shim.js';
import type { PanShellPathResult } from '../../../src/lib/pan-shell-path.js';

describe('installPanCliShimStep', () => {
  it('logs the added startup file after a successful write', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'written', dir: '/h/cli-bin' }));
    const ensurePath = vi.fn(async (): Promise<PanShellPathResult> => ({ status: 'added', files: ['/h/.bashrc'] }));

    await installPanCliShimStep({ write, ensurePath, log });

    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim written to /h/cli-bin'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/h/.bashrc'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Open a new terminal'));
  });

  it('logs the export line for a manual result', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'written', dir: '/h/cli-bin' }));
    const ensurePath = vi.fn(async (): Promise<PanShellPathResult> => ({
      status: 'manual',
      reason: 'running under sudo',
      line: 'export PATH="$PATH:/h/cli-bin"',
    }));

    await installPanCliShimStep({ write, ensurePath, log });

    expect(log).toHaveBeenCalledWith(expect.stringContaining('running under sudo'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('export PATH="$PATH:/h/cli-bin"'));
  });

  it('logs only the shim line for a reachable result', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'written', dir: '/h/cli-bin' }));
    const ensurePath = vi.fn(async (): Promise<PanShellPathResult> => ({ status: 'reachable', path: '/h/cli-bin/pan' }));

    await installPanCliShimStep({ write, ensurePath, log });

    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim written to /h/cli-bin'));
  });

  it('never calls ensurePath and logs a warning on a failed write (error)', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'error', message: 'disk full' }));
    const ensurePath = vi.fn();

    await expect(installPanCliShimStep({ write, ensurePath, log })).resolves.toBeUndefined();

    expect(ensurePath).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim not written: disk full'));
  });

  it('never calls ensurePath and logs a warning for a missing CLI bundle', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'missing-bundle', bundle: '/r/dist/cli/index.js' }));
    const ensurePath = vi.fn();

    await installPanCliShimStep({ write, ensurePath, log });

    expect(ensurePath).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim not written: CLI bundle missing at /r/dist/cli/index.js'));
  });

  it('resolves and logs a warning when ensurePath rejects', async () => {
    const log = vi.fn();
    const write = vi.fn(async (): Promise<PanCliShimWriteResult> => ({ status: 'written', dir: '/h/cli-bin' }));
    const ensurePath = vi.fn(async (): Promise<never> => { throw new Error('boom'); });

    await expect(installPanCliShimStep({ write, ensurePath, log })).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('pan shim written to /h/cli-bin'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});
