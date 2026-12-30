import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command, CommanderError } from 'commander';
import { exitCli, registerCliExitFinalizer } from '../../../src/cli/exit.js';
import { classifyCliInvocation, runCli } from '../../../src/cli/cli-run.js';
import { isCommanderExit, throwOnCommanderExit } from '../../../src/cli/commander-exit.js';
import { notifyGitHubRefusal, type GitHubRefusalEvent } from '../../../src/lib/github-quota/refusal-listeners.js';
import {
  getCliTelemetryFlushForProcess,
  isCliExitingForProcess,
  markCliExitingForProcess,
  setAnalyticsClientTypeForProcess,
  setCliTelemetryFlushForProcess,
} from '../../../src/lib/telemetry/process-mode.js';
import { TerminalBackendUnavailableError } from '../../../src/lib/terminal-backends/types.js';
import type { FinishCliTelemetryInput } from '../../../src/cli/telemetry.js';

const argv = (...args: string[]) => ['node', 'pan', ...args];

function refusal(n: number): GitHubRefusalEvent {
  return { caller: 'pr-sync', pool: 'user', bucket: 'graphql', kind: n % 2 === 0 ? 'primary' : 'secondary', ownUsageLow: true };
}

function harness(args: string[], parse: () => Promise<unknown> = async () => undefined) {
  const order: string[] = [];
  const finishCliTelemetry = vi.fn(async (_input: FinishCliTelemetryInput) => {
    order.push('finish');
  });
  const deps = {
    argv: args,
    now: () => 4_242,
    parse: vi.fn(async () => {
      order.push('parse');
      return parse();
    }),
    pinPermissionMode: vi.fn(async () => {
      order.push('pin');
    }),
    loadTelemetry: vi.fn(async () => ({ finishCliTelemetry })),
    flushLedger: vi.fn(async () => {
      order.push('flush');
    }),
  };
  return { deps, order, finishCliTelemetry };
}

describe('classifyCliInvocation (PAN-6443)', () => {
  it.each(['--version', '-V', '--help', '-h', 'help'])('classifies `pan %s` as metadata', (token) => {
    expect(classifyCliInvocation(argv(token))).toBe('metadata');
  });

  it('classifies `pan help start` as metadata, vault as vault, and everything else as a command', () => {
    expect(classifyCliInvocation(argv('help', 'start'))).toBe('metadata');
    expect(classifyCliInvocation(argv('vault', 'status'))).toBe('vault');
    expect(classifyCliInvocation(argv('status'))).toBe('command');
    expect(classifyCliInvocation(argv('start', '--help'))).toBe('command');
    expect(classifyCliInvocation([])).toBe('command');
  });
});

describe('runCli (PAN-6443)', () => {
  afterEach(() => {
    registerCliExitFinalizer(async () => undefined);
    setAnalyticsClientTypeForProcess('server');
    setCliTelemetryFlushForProcess('in-process');
    markCliExitingForProcess(false);
    process.exitCode = undefined;
  });

  it('runs a metadata invocation without telemetry, the permission pin or the ledger flush', async () => {
    const { deps } = harness(argv('--help'));

    await runCli(deps);

    expect(deps.parse).toHaveBeenCalledOnce();
    expect(deps.loadTelemetry).not.toHaveBeenCalled();
    expect(deps.pinPermissionMode).not.toHaveBeenCalled();
    expect(deps.flushLedger).not.toHaveBeenCalled();
  });

  it('pins the permission mode, runs the command, then finishes telemetry once with ok: true', async () => {
    const { deps, order, finishCliTelemetry } = harness(argv('status'));

    await runCli(deps);

    expect(order).toEqual(['pin', 'parse', 'finish']);
    expect(finishCliTelemetry).toHaveBeenCalledOnce();
    expect(finishCliTelemetry).toHaveBeenCalledWith(expect.objectContaining({
      ok: true,
      argv: argv('status'),
      startedAt: 4_242,
      refusals: [],
    }));
    expect(getCliTelemetryFlushForProcess()).toBe('detached');
  });

  it('finishes with ok: false and rethrows when the command throws', async () => {
    const failure = new Error('boom');
    const { deps, finishCliTelemetry } = harness(argv('status'), async () => {
      throw failure;
    });

    await expect(runCli(deps)).rejects.toBe(failure);

    expect(finishCliTelemetry).toHaveBeenCalledOnce();
    expect(finishCliTelemetry).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it('buffers at most five refusals notified during the command and marks exiting only at finish', async () => {
    let exitingDuringParse: boolean | undefined;
    let exitingAtFinish: boolean | undefined;
    const { deps, finishCliTelemetry } = harness(argv('status'), async () => {
      exitingDuringParse = isCliExitingForProcess();
      for (let n = 0; n < 7; n++) notifyGitHubRefusal(refusal(n));
    });
    finishCliTelemetry.mockImplementation(async () => {
      exitingAtFinish = isCliExitingForProcess();
    });

    await runCli(deps);
    notifyGitHubRefusal(refusal(99));

    const input = finishCliTelemetry.mock.calls[0]![0];
    expect(input.refusals).toEqual([0, 1, 2, 3, 4].map(refusal));
    expect(exitingDuringParse).toBe(false);
    expect(exitingAtFinish).toBe(true);
  });

  it('keeps a refusal notified after finish out of the reported list', async () => {
    const { deps, finishCliTelemetry } = harness(argv('status'), async () => {
      notifyGitHubRefusal(refusal(0));
    });

    await runCli(deps);
    notifyGitHubRefusal(refusal(1));

    expect(finishCliTelemetry.mock.calls[0]![0].refusals).toEqual([refusal(0)]);
  });

  it('finishes telemetry once with ok: false when the command calls exitCli(3)', async () => {
    const exitError = new Error('process exited');
    const exit = vi.fn((): never => {
      throw exitError;
    });
    const { deps, finishCliTelemetry } = harness(argv('status'), async () => exitCli(3, exit));

    await expect(runCli(deps)).rejects.toBe(exitError);

    expect(exit).toHaveBeenCalledWith(3);
    expect(finishCliTelemetry).toHaveBeenCalledOnce();
    expect(finishCliTelemetry).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it('PAN-6849: resolves and leaves process.exitCode unset when loadTelemetry rejects for a successful command', async () => {
    const { deps } = harness(argv('status'));
    deps.loadTelemetry.mockRejectedValue(Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' }));

    await runCli(deps);

    expect(process.exitCode).toBeUndefined();
  });

  it('PAN-6849: keeps process.exitCode at 2 when loadTelemetry rejects and the command set it', async () => {
    const { deps } = harness(argv('status'), async () => {
      process.exitCode = 2;
    });
    deps.loadTelemetry.mockRejectedValue(Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' }));

    await runCli(deps);

    expect(process.exitCode).toBe(2);
  });

  it('PAN-6849: still exits with the code passed to exitCli when loadTelemetry rejects', async () => {
    const exitError = new Error('process exited');
    const exit = vi.fn((): never => {
      throw exitError;
    });
    const { deps } = harness(argv('status'), async () => exitCli(3, exit));
    deps.loadTelemetry.mockRejectedValue(Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' }));

    await expect(runCli(deps)).rejects.toBe(exitError);

    expect(exit).toHaveBeenCalledWith(3);
  });

  it('PAN-6849: rejects with the command error, not the module error, when loadTelemetry rejects and the command throws', async () => {
    const failure = new Error('boom');
    const { deps } = harness(argv('status'), async () => {
      throw failure;
    });
    deps.loadTelemetry.mockRejectedValue(Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' }));

    await expect(runCli(deps)).rejects.toBe(failure);
  });

  it('PAN-6849: resolves when the telemetry module loads but finishCliTelemetry rejects', async () => {
    const { deps, finishCliTelemetry } = harness(argv('status'));
    finishCliTelemetry.mockRejectedValue(new Error('send failed'));

    await runCli(deps);

    expect(process.exitCode).toBeUndefined();
  });

  it('PAN-6907: drains, then exits with Commander\'s code, and loads no telemetry', async () => {
    const commanderError = new CommanderError(1, 'commander.unknownCommand', 'unknown command');
    const { deps } = harness(argv('nope'), async () => {
      throw commanderError;
    });
    const drain = vi.fn(async () => undefined);
    const exit = vi.fn((_code: number): never => {
      throw new Error('exited');
    });

    await expect(runCli({ ...deps, drain, exit })).rejects.toThrow('exited');

    expect(drain).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(deps.loadTelemetry).not.toHaveBeenCalled();
  });

  it('PAN-8103: adds the pan commands to an error about Herdr, which itself names none', async () => {
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const failure = new TerminalBackendUnavailableError('herdr', 'No binary.');
    const { deps } = harness(argv('spawn'), async () => { throw failure; });
    await expect(runCli({ ...deps, drain: async () => undefined })).rejects.toBe(failure);
    const text = written.mock.calls.map(([chunk]) => String(chunk)).join('');
    written.mockRestore();
    expect(text).toContain('run `pan install`');
  });

  it('PAN-6907: drains before it rethrows a command error', async () => {
    const failure = new Error('boom');
    const { deps } = harness(argv('status'), async () => {
      throw failure;
    });
    const order: string[] = [];
    const drain = vi.fn(async () => {
      order.push('drain');
    });
    const exit = vi.fn((_code: number): never => {
      throw new Error('should not exit');
    });

    await expect(runCli({ ...deps, drain, exit })).rejects.toBe(failure);

    expect(order).toEqual(['drain']);
    expect(exit).not.toHaveBeenCalled();
  });

  it('PAN-6907: throwOnCommanderExit covers a command added with addCommand', () => {
    const parent = new Command();
    const child = new Command('child');
    parent.addCommand(child);
    parent.configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
    child.configureOutput({ writeOut: () => undefined, writeErr: () => undefined });
    throwOnCommanderExit(parent);

    let caught: unknown;
    try {
      parent.parse(['child', '--help'], { from: 'user' });
    } catch (error) {
      caught = error;
    }

    expect(isCommanderExit(caught)).toBe(true);
  });
});
