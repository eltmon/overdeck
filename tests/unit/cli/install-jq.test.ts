import { describe, expect, it, vi } from 'vitest';

import { HOOKS_SKIPPED_NO_JQ, runJqAndHooksStep, type JqStepSpinner } from '../../../src/cli/commands/install-jq.js';
import type { JqInstallOutcome } from '../../../src/lib/prereqs/jq.js';

function fakeSpinner(): JqStepSpinner & { calls: { level: string; text: string }[] } {
  const calls: { level: string; text: string }[] = [];
  return {
    calls,
    start: (text: string) => calls.push({ level: 'start', text }),
    succeed: (text: string) => calls.push({ level: 'succeed', text }),
    info: (text: string) => calls.push({ level: 'info', text }),
    warn: (text: string) => calls.push({ level: 'warn', text }),
  };
}

describe('runJqAndHooksStep (PAN-6656)', () => {
  it('case 1: an installed outcome succeeds the spinner and runs the hooks step', async () => {
    const spinner = fakeSpinner();
    const setupHooks = vi.fn().mockResolvedValue(undefined);
    const outcome: JqInstallOutcome = { status: 'installed', message: 'Installed jq 1.8.1 to ~/.overdeck/cli-bin/jq (checksum verified); agent launches put this directory on PATH' };

    const result = await runJqAndHooksStep({ spinner, setupHooks, ensure: async () => outcome });

    expect(result).toBe(outcome);
    expect(spinner.calls).toContainEqual({ level: 'succeed', text: outcome.message });
    expect(setupHooks).toHaveBeenCalledTimes(1);
  });

  it('case 2: a failed outcome with a fix warns twice and never runs the hooks step', async () => {
    const spinner = fakeSpinner();
    const setupHooks = vi.fn().mockResolvedValue(undefined);
    const outcome: JqInstallOutcome = { status: 'failed', message: 'Could not download jq 1.8.1 from https://…: HTTP 503', fix: 'Check network access to github.com, then run pan install again' };

    const result = await runJqAndHooksStep({ spinner, setupHooks, ensure: async () => outcome });

    expect(result).toBe(outcome);
    expect(spinner.calls).toContainEqual({ level: 'warn', text: `${outcome.message} — ${outcome.fix}` });
    expect(spinner.calls).toContainEqual({ level: 'warn', text: `${HOOKS_SKIPPED_NO_JQ} — ${outcome.fix}` });
    expect(setupHooks).not.toHaveBeenCalled();
  });

  it('case 3: a present outcome infos the spinner and still runs the hooks step', async () => {
    const spinner = fakeSpinner();
    const setupHooks = vi.fn().mockResolvedValue(undefined);
    const outcome: JqInstallOutcome = { status: 'present', message: 'jq already installed (jq-1.7) at /usr/bin/jq' };

    const result = await runJqAndHooksStep({ spinner, setupHooks, ensure: async () => outcome });

    expect(result).toBe(outcome);
    expect(spinner.calls).toContainEqual({ level: 'info', text: outcome.message });
    expect(setupHooks).toHaveBeenCalledTimes(1);
  });
});
