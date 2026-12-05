import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { managedSocatPath, sha256Hex, socatPathEntry } from '../socat.js';
import {
  AGENT_ISOLATION_IN_BUILD,
  agentIsolationWillBeUsed,
  installIsolationPrerequisites,
  isolationPrerequisitesReady,
  type StepSpinner,
} from '../step.js';

function recordingSpinner() {
  const lines: Array<[string, string | undefined]> = [];
  const spinner: StepSpinner = {
    start: (text) => lines.push(['start', text]),
    stop: () => lines.push(['stop', undefined]),
    succeed: (text) => lines.push(['succeed', text]),
    info: (text) => lines.push(['info', text]),
    warn: (text) => lines.push(['warn', text]),
  };
  return { spinner, lines };
}

const GOOD = new TextEncoder().encode('pretend socat');

describe('installIsolationPrerequisites (PAN-6073)', () => {
  it('does nothing and prints nothing off Linux', async () => {
    const { spinner, lines } = recordingSpinner();
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await installIsolationPrerequisites('install', spinner, { platform: 'darwin', socat: { fetchImpl } });
    expect(lines).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('pan sync installs socat and reports bubblewrap as the one step left, without prompting', async () => {
    const home = await mkdtemp(join(tmpdir(), 'isolation-step-test-'));
    const { spinner, lines } = recordingSpinner();
    const runInTerminal = vi.fn(async () => 0);
    const log = vi.fn();
    await installIsolationPrerequisites('sync', spinner, {
      platform: 'linux',
      log,
      isolationInUse: async () => true,
      socat: {
        home,
        arch: 'x64',
        pins: { x86_64: sha256Hex(GOOD), aarch64: 'x' },
        fetchImpl: (async () => new Response(GOOD)) as typeof fetch,
      },
      bubblewrap: { which: () => null, detectPackageManager: async () => 'dnf', isInteractive: () => true, runInTerminal },
    });

    expect(lines).toContainEqual(['succeed', 'Installed socat 1.8.1.3 to ~/.overdeck/bin/isolation/socat (checksum verified)']);
    const warn = lines.find(([kind]) => kind === 'warn');
    expect(warn?.[1]).toContain('One step left — run: sudo dnf install -y bubblewrap');
    expect(runInTerminal).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('pan install in a terminal stops the spinner and explains the sudo prompt before it runs', async () => {
    const home = await mkdtemp(join(tmpdir(), 'isolation-step-test-'));
    const { spinner, lines } = recordingSpinner();
    const events: string[] = [];
    let installed = false;
    await installIsolationPrerequisites('install', spinner, {
      platform: 'linux',
      log: (line) => events.push(`log:${line}`),
      isolationInUse: async () => true,
      socat: { home, arch: 'x64', pins: { x86_64: sha256Hex(GOOD), aarch64: 'x' }, fetchImpl: (async () => new Response(GOOD)) as typeof fetch },
      bubblewrap: {
        which: () => (installed ? '/usr/bin/bwrap' : null),
        detectPackageManager: async () => 'pacman',
        isInteractive: () => true,
        runInTerminal: async (command) => {
          events.push(`run:${command}`);
          installed = true;
          return 0;
        },
      },
    });

    const runIndex = events.findIndex((e) => e.startsWith('run:'));
    expect(events[runIndex]).toBe('run:sudo pacman -S --noconfirm bubblewrap');
    expect(events.slice(0, runIndex).some((e) => e.includes('sudo may ask for your password'))).toBe(true);
    expect(lines).toContainEqual(['stop', undefined]);
    expect(lines).toContainEqual(['succeed', 'Installed bubblewrap for agent isolation']);
  });

  it('this build has agent isolation', () => {
    expect(AGENT_ISOLATION_IN_BUILD).toBe(true);
  });

  it('when agent isolation will not be used, pan install in a terminal reports bubblewrap and never prompts', async () => {
    const home = await mkdtemp(join(tmpdir(), 'isolation-step-test-'));
    const { spinner, lines } = recordingSpinner();
    const runInTerminal = vi.fn(async () => 0);
    await installIsolationPrerequisites('install', spinner, {
      platform: 'linux',
      log: vi.fn(),
      isolationInUse: async () => false,
      socat: { home, arch: 'x64', pins: { x86_64: sha256Hex(GOOD), aarch64: 'x' }, fetchImpl: (async () => new Response(GOOD)) as typeof fetch },
      bubblewrap: { which: () => null, detectPackageManager: async () => 'apk', isInteractive: () => true, runInTerminal },
    });
    expect(runInTerminal).not.toHaveBeenCalled();
    const info = lines.filter(([kind]) => kind === 'info').map(([, text]) => text).join('\n');
    expect(info).toContain('sudo apk add bubblewrap');
  });
});

describe('agentIsolationWillBeUsed (PAN-6073)', () => {
  it('is false while the build has no agent isolation, whatever the config says', async () => {
    const readRawConfig = vi.fn(async () => ({}));
    expect(await agentIsolationWillBeUsed({ inBuild: false, readRawConfig })).toBe(false);
    expect(readRawConfig).not.toHaveBeenCalled();
  });

  it('reads agents.isolation.enabled from the raw config once the build has it', async () => {
    expect(await agentIsolationWillBeUsed({ inBuild: true, readRawConfig: async () => ({}) })).toBe(true);
    expect(await agentIsolationWillBeUsed({ inBuild: true, readRawConfig: async () => null })).toBe(true);
    expect(await agentIsolationWillBeUsed({ inBuild: true, readRawConfig: async () => ({ agents: { isolation: { enabled: true } } }) })).toBe(true);
    expect(await agentIsolationWillBeUsed({ inBuild: true, readRawConfig: async () => ({ agents: { isolation: { enabled: false } } }) })).toBe(false);
  });
});

describe('isolationPrerequisitesReady (PAN-6073)', () => {
  const pins = { x86_64: sha256Hex(GOOD), aarch64: 'x' } as const;

  it('is false while the managed socat is missing, so pan sync --if-changed retries it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'isolation-ready-test-'));
    expect(await isolationPrerequisitesReady({ home, platform: 'linux', arch: 'x64', pins })).toBe(false);
  });

  it('is true once it matches the pin, and off Linux', async () => {
    const home = await mkdtemp(join(tmpdir(), 'isolation-ready-test-'));
    await mkdir(socatPathEntry(home), { recursive: true });
    await writeFile(managedSocatPath(home), GOOD, { mode: 0o755 });
    expect(await isolationPrerequisitesReady({ home, platform: 'linux', arch: 'x64', pins })).toBe(true);
    expect(await isolationPrerequisitesReady({ home, platform: 'darwin' })).toBe(true);
  });
});
