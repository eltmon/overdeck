/** PAN-5754 D-12: the sandbox prerequisite report, per-distro install commands and the up-front warning. */
import { describe, expect, it } from 'vitest';

import {
  checkClaudeSandboxPrerequisites,
  claudeSandboxUnavailableMessage,
  isolationPrerequisiteWarning,
  osReleaseFamilies,
  sandboxInstallCommand,
} from '../prerequisites.js';

const missing = (...names: string[]) => async (binary: string) => (names.includes(binary) ? null : `/usr/bin/${binary}`);

describe('sandboxInstallCommand', () => {
  it.each([
    ['ID=ubuntu\nID_LIKE=debian\n', 'sudo apt-get install bubblewrap socat'],
    ['ID=debian\n', 'sudo apt-get install bubblewrap socat'],
    ['ID="fedora"\n', 'sudo dnf install bubblewrap socat'],
    ['ID="rocky"\nID_LIKE="rhel centos fedora"\n', 'sudo dnf install bubblewrap socat'],
    ['ID=arch\n', 'sudo pacman -S bubblewrap socat'],
    ['ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n', 'sudo zypper install bubblewrap socat'],
    ['ID=alpine\n', 'sudo apk add bubblewrap socat'],
  ])('%j -> %s', (osRelease, command) => {
    expect(sandboxInstallCommand(['bwrap', 'socat'], osRelease)).toBe(command);
  });

  it('installs only what is missing, and falls back to a generic instruction', () => {
    expect(sandboxInstallCommand(['socat'], 'ID=ubuntu\n')).toBe('sudo apt-get install socat');
    expect(sandboxInstallCommand(['bwrap'], null)).toBe("install bubblewrap with your distribution's package manager");
    expect(osReleaseFamilies('ID=pop\nID_LIKE="ubuntu debian"\n')).toEqual(['pop', 'ubuntu', 'debian']);
  });
});

describe('the refusal and the up-front warning', () => {
  it('names the missing binary, the install command and the escape hatch', async () => {
    const report = await checkClaudeSandboxPrerequisites({ platform: 'linux', which: missing('socat'), osRelease: async () => 'ID=ubuntu\n' });
    expect(claudeSandboxUnavailableMessage(report)).toBe(
      'agent isolation: Claude Code sandbox unavailable (missing: socat). Install with: sudo apt-get install socat, '
      + 'or set agents.isolation.enabled: false in ~/.overdeck/config.yaml to run agents unisolated',
    );
  });

  it('warns up front only when isolation is on and something is missing on Linux', async () => {
    const warning = await isolationPrerequisiteWarning({ config: {}, platform: 'linux', which: missing('bwrap', 'socat'), osRelease: async () => 'ID=arch\n' });
    expect(warning).toContain('bwrap and socat');
    expect(warning).toContain('sudo pacman -S bubblewrap socat');
    expect(warning).toContain('agents.isolation.enabled: false');
    expect(await isolationPrerequisiteWarning({ config: {}, platform: 'linux', which: missing() })).toBeNull();
    expect(await isolationPrerequisiteWarning({ config: { agents: { isolation: { enabled: false } } }, platform: 'linux', which: missing('socat') })).toBeNull();
    expect(await isolationPrerequisiteWarning({ config: {}, platform: 'darwin', which: missing('socat') })).toBeNull();
  });
});
