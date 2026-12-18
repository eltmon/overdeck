import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeName } from '../../runtimes/types.js';
import { findAgentRuntimePidInSubtree } from '../runtime-pid-probe.js';

// Moved here from src/lib/agents/runtime-command.ts, which no production code called (PAN-3958 CH-8).
/**
 * True when the pane's process subtree contains the expected harness runtime.
 * The walk lives in runtime-pid-probe.ts (PAN-3849) so the liveness oracle and
 * its no-loss audit share one mockable boundary.
 */
async function hasAgentRuntimeInSubtree(rootPid: string, harness: RuntimeName = 'claude-code'): Promise<boolean> {
  return (await findAgentRuntimePidInSubtree(rootPid, harness)) !== null;
}

/**
 * PAN-3879 — `hasAgentRuntimeInSubtree` must know the runtime binaries per
 * harness. Codex app-server sessions exec `node dist/codex-app-server-host.js`,
 * so the pane comm is `node`, not `codex`; matching bare `node` would
 * false-positive on any node child, so the host script is matched in the full
 * command line instead.
 */

type ProcInfo = { comm: string; args: string };

const execMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: execMocks.execFile };
});

/** Serve a process table as the one `ps -eo pid=,ppid=,comm=,args=` the probe runs (PAN-6441). */
function installProcTable(procs: Record<string, ProcInfo>, children: Record<string, string[]>): void {
  const parentOf = new Map<string, string>();
  for (const [parent, kids] of Object.entries(children)) {
    for (const kid of kids) parentOf.set(kid, parent);
  }
  const output = Object.entries(procs)
    .map(([pid, info]) => `${pid.padStart(7)} ${(parentOf.get(pid) ?? '1').padStart(7)} ${info.comm.padEnd(15)} ${info.args}`)
    .join('\n');
  execMocks.execFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: unknown, result?: { stdout: string }) => void) => {
    cb(null, { stdout: `${output}\n` });
  });
}

describe('hasAgentRuntimeInSubtree (PAN-3879)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('finds a live claude process by comm', async () => {
    installProcTable(
      { '100': { comm: 'bash', args: 'bash launcher.sh' }, '101': { comm: 'claude', args: 'claude --model x' } },
      { '100': ['101'] },
    );

    await expect(hasAgentRuntimeInSubtree('100', 'claude-code')).resolves.toBe(true);
  });

  it('finds acp-host for opencode and acp harnesses', async () => {
    installProcTable(
      { '100': { comm: 'bash', args: 'bash launcher.sh' }, '101': { comm: 'acp-host', args: 'acp-host --model y' } },
      { '100': ['101'] },
    );

    await expect(hasAgentRuntimeInSubtree('100', 'opencode')).resolves.toBe(true);
    await expect(hasAgentRuntimeInSubtree('100', 'acp')).resolves.toBe(true);
    await expect(hasAgentRuntimeInSubtree('100', 'claude-code')).resolves.toBe(false);
  });

  it('finds the codex app-server host by its script name in args', async () => {
    installProcTable(
      {
        '100': { comm: 'bash', args: 'bash' },
        '101': { comm: 'node', args: "node '/opt/overdeck/dist/codex-app-server-host.js' --effort high" },
      },
      { '100': ['101'] },
    );

    await expect(hasAgentRuntimeInSubtree('100', 'codex')).resolves.toBe(true);
  });

  it('does not match an unrelated node process for the codex harness', async () => {
    installProcTable(
      {
        '100': { comm: 'bash', args: 'bash' },
        '101': { comm: 'node', args: 'node server.js' },
      },
      { '100': ['101'] },
    );

    await expect(hasAgentRuntimeInSubtree('100', 'codex')).resolves.toBe(false);
  });

  it('returns false for a bare shell with no runtime descendant', async () => {
    installProcTable(
      { '100': { comm: 'bash', args: 'bash' } },
      {},
    );

    await expect(hasAgentRuntimeInSubtree('100', 'claude-code')).resolves.toBe(false);
    await expect(hasAgentRuntimeInSubtree('100', 'codex')).resolves.toBe(false);
  });
});
