import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeBackendPane, isWorkspaceGone, launchAgentPane } from '../../../../src/lib/terminal-backends/launch.js';
import { inventoryCacheGeneration } from '../../../../src/lib/terminal-backends/inventory-cache.js';
import { registerTerminalBackend, resolveTerminalBackend } from '../../../../src/lib/terminal-backends/registry.js';
import type {
  AgentPaneRef,
  TerminalBackend,
  WorkspaceRef,
} from '../../../../src/lib/terminal-backends/types.js';

/**
 * PAN-5842 D12: the residue reaper may close a restored workspace between
 * workspaceFor adopting it and startAgent. launchAgentPane resolves the
 * workspace and starts the agent once more when Herdr answers
 * `workspace_not_found`; any other failure, or a second one, propagates.
 */

function workspaceRef(n: number): WorkspaceRef {
  return { backend: 'herdr', workspaceId: `w${n}`, issueId: 'PAN-1', cwd: '/w/feature-pan-1' };
}

function paneRef(n: number): AgentPaneRef {
  return { backend: 'herdr', workspaceId: `w${n}`, paneId: `w${n}:p1`, terminalId: `w${n}:p1`, agentName: 'agent-pan-1' };
}

function herdrError(code: string): Error {
  // The backend error wraps the Herdr API error that carries the code.
  return new Error('herdr tab.create failed', { cause: Object.assign(new Error(`${code}: no such workspace`), { code }) });
}

function fakeBackend(failures: readonly Error[]) {
  const workspaces: WorkspaceRef[] = [];
  const started: WorkspaceRef[] = [];
  let workspaceCalls = 0;
  const backend = {
    name: 'herdr',
    workspaceFor: () => {
      workspaceCalls += 1;
      const ref = workspaceRef(workspaceCalls);
      workspaces.push(ref);
      return Effect.succeed(ref);
    },
    startAgent: (workspace: WorkspaceRef) => {
      started.push(workspace);
      const failure = failures[started.length - 1];
      return failure ? Effect.fail(failure) : Effect.succeed(paneRef(started.length));
    },
  } as unknown as TerminalBackend;
  return { backend, workspaces, started };
}

const request = {
  issueId: 'PAN-1',
  cwd: '/w/feature-pan-1',
  agentId: 'agent-pan-1',
  argv: ['bash', 'launcher.sh'],
  env: {},
  tokens: { issue: 'PAN-1', role: 'work' as const, harness: 'codex', model: 'm' },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('launchAgentPane workspace_not_found retry (PAN-5842)', () => {
  it('re-resolves the workspace and starts the agent when the first start fails with workspace_not_found', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeBackend([herdrError('workspace_not_found')]);

    const pane = await launchAgentPane(request, fake.backend);

    expect(fake.workspaces).toHaveLength(2);
    expect(fake.started.map((ref) => ref.workspaceId)).toEqual(['w1', 'w2']);
    expect(pane).toEqual(paneRef(2));
    expect(warn).toHaveBeenCalledWith('[launch] workspace closed under agent-pan-1; placing again');
  });

  it('does not retry other failures', async () => {
    const fake = fakeBackend([herdrError('pane_not_found')]);

    await expect(launchAgentPane(request, fake.backend)).rejects.toThrow('herdr tab.create failed');
    expect(fake.started).toHaveLength(1);
    expect(fake.workspaces).toHaveLength(1);
  });

  it('propagates a second workspace_not_found', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = fakeBackend([herdrError('workspace_not_found'), herdrError('workspace_not_found')]);

    await expect(launchAgentPane(request, fake.backend)).rejects.toThrow('herdr tab.create failed');
    expect(fake.started).toHaveLength(2);
  });
});

describe('isWorkspaceGone', () => {
  it('finds the code anywhere in the cause chain, or in a message', () => {
    expect(isWorkspaceGone(herdrError('workspace_not_found'))).toBe(true);
    expect(isWorkspaceGone(new Error('request failed: workspace_not_found'))).toBe(true);
    expect(isWorkspaceGone(herdrError('agent_name_taken'))).toBe(false);
    expect(isWorkspaceGone(undefined)).toBe(false);
  });
});

describe('launch paths invalidate the live-agent inventory cache (PAN-6441)', () => {
  it('after a successful launch and after a failed one', async () => {
    let before = inventoryCacheGeneration();
    await launchAgentPane(request, fakeBackend([]).backend);
    expect(inventoryCacheGeneration()).toBeGreaterThan(before);

    before = inventoryCacheGeneration();
    await expect(launchAgentPane(request, fakeBackend([herdrError('pane_not_found')]).backend)).rejects.toThrow();
    expect(inventoryCacheGeneration()).toBeGreaterThan(before);
  });

  it('after closeBackendPane closes a Herdr pane', async () => {
    const real = resolveTerminalBackend('herdr');
    const closed: unknown[] = [];
    registerTerminalBackend({ ...real, name: 'herdr', close: (ref: unknown) => { closed.push(ref); return Effect.succeed({ ok: true }); } } as unknown as TerminalBackend);
    try {
      const before = inventoryCacheGeneration();
      await closeBackendPane(paneRef(1));
      expect(closed).toEqual([paneRef(1)]);
      expect(inventoryCacheGeneration()).toBeGreaterThan(before);
    } finally {
      registerTerminalBackend(real);
    }
  });
});
