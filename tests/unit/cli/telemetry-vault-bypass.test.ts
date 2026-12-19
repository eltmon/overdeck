// PAN-2609 P-12: `pan vault` sends no telemetry. PAN-6443: the CLI runs through
// runCli, which never loads the telemetry module for vault but still lands
// queued GitHub quota ledger writes before exit.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCliExitFinalizer } from '../../../src/cli/exit.js';
import { runCli } from '../../../src/cli/cli-run.js';
import { setCliTelemetryFlushForProcess } from '../../../src/lib/telemetry/process-mode.js';

function deps(argv: string[]) {
  return {
    argv,
    parse: vi.fn(async () => undefined),
    pinPermissionMode: vi.fn(async () => undefined),
    loadTelemetry: vi.fn(async () => ({ finishCliTelemetry: vi.fn(async () => undefined) })),
    flushLedger: vi.fn(async () => undefined),
  };
}

describe('pan vault telemetry bypass (P-12)', () => {
  afterEach(() => {
    registerCliExitFinalizer(async () => undefined);
    setCliTelemetryFlushForProcess('in-process');
  });

  it('ac1: pan vault runs without loading telemetry and flushes the ledger once', async () => {
    const run = deps(['node', 'pan', 'vault', 'status']);

    await runCli(run);

    expect(run.parse).toHaveBeenCalledOnce();
    expect(run.loadTelemetry).not.toHaveBeenCalled();
    expect(run.flushLedger).toHaveBeenCalledOnce();
    expect(run.pinPermissionMode).toHaveBeenCalledOnce();
  });

  it('ac2: other verbs load telemetry after the command and never flush through the vault path', async () => {
    const run = deps(['node', 'pan', 'status']);

    await runCli(run);

    expect(run.parse).toHaveBeenCalledOnce();
    expect(run.loadTelemetry).toHaveBeenCalledOnce();
    expect(run.flushLedger).not.toHaveBeenCalled();
  });

  it('PAN-6849: rejects with the command error, not the ledger error, when flushLedger rejects during pan vault status', async () => {
    const failure = new Error('boom');
    const run = deps(['node', 'pan', 'vault', 'status']);
    run.parse.mockImplementation(async () => {
      throw failure;
    });
    run.flushLedger.mockRejectedValue(new Error('ledger write failed'));

    await expect(runCli(run)).rejects.toBe(failure);
  });
});
