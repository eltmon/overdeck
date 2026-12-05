import { describe, expect, it, vi } from 'vitest';

import { detectLinuxPackageManager, getLinuxInstallCommand, type LinuxPackageManager } from '../../prereqs/registry.js';
import {
  BUBBLEWRAP_GENERIC_STEP,
  canPromptForSudo,
  ensureBubblewrap,
  formatBubblewrapOutcome,
  INTERRUPTED_EXIT_CODE,
  type BubblewrapDeps,
} from '../bubblewrap.js';

/** Every child process is a fake: no test can reach sudo or a package manager. */
function fakes(overrides: Partial<BubblewrapDeps> = {}) {
  const runInTerminal = vi.fn(async (_command: string) => 0);
  const beforePrompt = vi.fn();
  const deps: BubblewrapDeps = {
    platform: 'linux',
    which: () => null,
    detectPackageManager: async () => 'apt-get',
    isInteractive: () => true,
    runInTerminal,
    beforePrompt,
    ...overrides,
  };
  return { deps, runInTerminal, beforePrompt };
}

const APT = 'sudo apt-get update && sudo apt-get install -y bubblewrap';

describe('ensureBubblewrap (PAN-6073)', () => {
  it('needs nothing off Linux', async () => {
    const which = vi.fn(() => null);
    const { deps, runInTerminal } = fakes({ platform: 'darwin', which });
    expect(await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps)).toEqual({ status: 'not-needed' });
    expect(which).not.toHaveBeenCalled();
    expect(runInTerminal).not.toHaveBeenCalled();
  });

  it('reports a bwrap already on PATH', async () => {
    const { deps, runInTerminal } = fakes({ which: () => '/usr/bin/bwrap' });
    expect(await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps)).toEqual({ status: 'present', path: '/usr/bin/bwrap' });
    expect(runInTerminal).not.toHaveBeenCalled();
  });

  it('pan sync never prompts: it reports the one remaining step with the exact command', async () => {
    const { deps, runInTerminal, beforePrompt } = fakes();
    const outcome = await ensureBubblewrap({ mode: 'sync', isolationInUse: true }, deps);
    expect(outcome).toMatchObject({ status: 'action-needed', command: APT });
    expect(runInTerminal).not.toHaveBeenCalled();
    expect(beforePrompt).not.toHaveBeenCalled();
    expect(formatBubblewrapOutcome(outcome)?.text).toContain(`One step left — run: ${APT}`);
  });

  it('pan install without a terminal reports the step instead of prompting', async () => {
    const { deps, runInTerminal } = fakes({ isInteractive: () => false });
    const outcome = await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps);
    expect(outcome).toMatchObject({ status: 'action-needed', command: APT });
    expect(runInTerminal).not.toHaveBeenCalled();
  });

  it('pan install in a terminal runs the package manager through sudo once', async () => {
    let installed = false;
    const runInTerminal = vi.fn(async () => {
      installed = true;
      return 0;
    });
    const { deps, beforePrompt } = fakes({ which: () => (installed ? '/usr/bin/bwrap' : null), runInTerminal });
    expect(await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps)).toEqual({ status: 'installed', command: APT });
    expect(runInTerminal).toHaveBeenCalledTimes(1);
    expect(runInTerminal).toHaveBeenCalledWith(APT);
    expect(beforePrompt).toHaveBeenCalledWith(APT);
  });

  it('a declined or failed sudo reports the command and does not throw', async () => {
    const { deps } = fakes({ runInTerminal: async () => 1 });
    expect(await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps)).toEqual({
      status: 'action-needed',
      command: APT,
      reason: 'the install command exited 1',
    });
  });

  it('never prompts while agent isolation will not be used: it defers and reports the command', async () => {
    const { deps, runInTerminal, beforePrompt } = fakes();
    const outcome = await ensureBubblewrap({ mode: 'install', isolationInUse: false }, deps);
    expect(outcome).toEqual({ status: 'deferred', command: APT });
    expect(runInTerminal).not.toHaveBeenCalled();
    expect(beforePrompt).not.toHaveBeenCalled();
    expect(formatBubblewrapOutcome(outcome)).toMatchObject({ level: 'info' });
    expect(formatBubblewrapOutcome(outcome)?.text).toContain(APT);
  });

  it('an interrupted sudo (Ctrl-C) reports the command and does not throw', async () => {
    const { deps } = fakes({ runInTerminal: async () => INTERRUPTED_EXIT_CODE });
    expect(await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps)).toEqual({
      status: 'action-needed',
      command: APT,
      reason: 'the install command was interrupted',
    });
  });

  it('without a supported package manager it reports the generic step and runs nothing', async () => {
    const { deps, runInTerminal } = fakes({ detectPackageManager: async () => null });
    expect(await ensureBubblewrap({ mode: 'install', isolationInUse: true }, deps)).toMatchObject({ status: 'action-needed', command: BUBBLEWRAP_GENERIC_STEP });
    expect(runInTerminal).not.toHaveBeenCalled();
  });
});

describe('package manager detection for bubblewrap (PAN-6073)', () => {
  const expected: Record<LinuxPackageManager, string> = {
    'apt-get': APT,
    dnf: 'sudo dnf install -y bubblewrap',
    pacman: 'sudo pacman -S --noconfirm bubblewrap',
    zypper: 'sudo zypper install -y bubblewrap',
    apk: 'sudo apk add bubblewrap',
  };

  for (const [packageManager, command] of Object.entries(expected) as Array<[LinuxPackageManager, string]>) {
    it(`detects ${packageManager} and builds its install command`, async () => {
      const available = vi.fn(async (name: string) => name === packageManager);
      const detected = await detectLinuxPackageManager(available);
      expect(detected).toBe(packageManager);
      expect(getLinuxInstallCommand('bubblewrap', detected as LinuxPackageManager)).toBe(command);
    });
  }

  it('finds none when no package manager answers', async () => {
    expect(await detectLinuxPackageManager(async () => false)).toBeNull();
  });
});

describe('canPromptForSudo (PAN-6073)', () => {
  const tty = { stdin: true, stdout: true };

  it('is true for a person at a terminal', () => {
    expect(canPromptForSudo({}, tty)).toBe(true);
  });

  it('is false without a terminal on both ends', () => {
    expect(canPromptForSudo({}, { stdin: false, stdout: true })).toBe(false);
    expect(canPromptForSudo({}, { stdin: true, stdout: false })).toBe(false);
  });

  it('is false in an Overdeck agent or conversation pane, which is a terminal nobody types a password into', () => {
    expect(canPromptForSudo({ OVERDECK_AGENT_ID: 'agent-pan-1' }, tty)).toBe(false);
    expect(canPromptForSudo({ OVERDECK_CONVERSATION: 'conv-1' }, tty)).toBe(false);
  });
});
