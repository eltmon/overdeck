/**
 * PAN-7056: `logPanShellPath` prints for `added`/`manual` only, and
 * `ensurePanCommandForLaunch` writes the shim before making it reachable,
 * without ever throwing.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { ensurePanCommandForLaunch, logPanShellPath } from '../../../src/cli/pan-path-step.js';
import type { PanShellPathResult } from '../../../src/lib/pan-shell-path.js';

function collectLogs(): { log: (line: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { log: (line: string) => lines.push(line), lines };
}

describe('logPanShellPath', () => {
  it('prints the tildified files and says to open a new terminal for added', () => {
    const { log, lines } = collectLogs();
    const file = join(homedir(), '.zshenv');
    logPanShellPath({ status: 'added', files: [file] }, log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('~/.zshenv');
    expect(lines[0]).toContain('Open a new terminal to use it.');
  });

  it('joins multiple added files with "and"', () => {
    const { log, lines } = collectLogs();
    const a = join(homedir(), '.bashrc');
    const b = join(homedir(), '.profile');
    logPanShellPath({ status: 'added', files: [a, b] }, log);
    expect(lines[0]).toContain('~/.bashrc and ~/.profile');
  });

  it('prints the reason and the line for manual', () => {
    const { log, lines } = collectLogs();
    const result: PanShellPathResult = { status: 'manual', reason: 'running under sudo', line: 'export PATH="$PATH:/h/.overdeck/cli-bin"' };
    logPanShellPath(result, log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('running under sudo');
    expect(lines[0]).toContain('export PATH="$PATH:/h/.overdeck/cli-bin"');
  });

  it.each<PanShellPathResult>([
    { status: 'reachable', path: '/usr/bin/pan' },
    { status: 'configured', file: '/home/u/.zshenv' },
    { status: 'unsupported' },
  ])('prints nothing for %j', (result) => {
    const { log, lines } = collectLogs();
    logPanShellPath(result, log);
    expect(lines).toHaveLength(0);
  });
});

describe('ensurePanCommandForLaunch', () => {
  it('logs the reason and never calls ensurePath when the shim write fails', async () => {
    const { log, lines } = collectLogs();
    const write = vi.fn().mockResolvedValue({ status: 'missing-bundle', bundle: '/x/dist/cli/index.js' });
    const ensurePath = vi.fn();

    await ensurePanCommandForLaunch({ write, ensurePath, log });

    expect(ensurePath).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('pan shim not written');
    expect(lines[0]).toContain('/x/dist/cli/index.js');
  });

  it('calls ensurePath and logs its result after a successful write', async () => {
    const { log, lines } = collectLogs();
    const write = vi.fn().mockResolvedValue({ status: 'written', dir: '/h/.overdeck/cli-bin' });
    const ensurePath = vi.fn().mockResolvedValue({ status: 'added', files: ['/h/.bashrc'] });

    await ensurePanCommandForLaunch({ write, ensurePath, log });

    expect(ensurePath).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Open a new terminal');
  });

  it('resolves and logs one warning line when ensurePath rejects', async () => {
    const { log, lines } = collectLogs();
    const write = vi.fn().mockResolvedValue({ status: 'written', dir: '/h/.overdeck/cli-bin' });
    const ensurePath = vi.fn().mockRejectedValue(new Error('boom'));

    await expect(ensurePanCommandForLaunch({ write, ensurePath, log })).resolves.toBeUndefined();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('boom');
  });
});
