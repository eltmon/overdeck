import { describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sha256Hex } from '../socat.js';
import { installIsolationPrerequisites, type StepSpinner } from '../step.js';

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
      socat: {
        home,
        arch: 'x64',
        pins: { x86_64: sha256Hex(GOOD), aarch64: 'x' },
        fetchImpl: (async () => new Response(GOOD)) as typeof fetch,
      },
      bubblewrap: { which: () => null, detectPackageManager: async () => 'dnf', isInteractive: () => true, runInTerminal },
    });

    expect(lines).toContainEqual(['succeed', 'Installed socat 1.8.1.3 to ~/.overdeck/bin/socat (checksum verified)']);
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
});
