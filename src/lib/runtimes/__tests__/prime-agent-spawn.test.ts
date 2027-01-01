/**
 * PAN-3668 WI-15 (prime-runtime-adapter.ac4): the Cloister runtime launches Prime
 * through the terminal-backend launch door and never through tmux directly.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmuxCli = vi.hoisted(() => ({ tmuxCreateSession: vi.fn(), tmuxKillSession: vi.fn(), tmuxSessionExists: vi.fn(async () => false) }));
vi.mock('../tmux-cli.js', () => tmuxCli);
vi.mock('../../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-binary.js')>()),
  prepareHarnessLaunch: vi.fn(async () => ({ binaryPath: '/opt/prime/bin/prime-agent', pathExport: 'export PATH="/opt/prime/bin:$PATH"' })),
}));
vi.mock('../../prime-agent/launcher-fields.js', () => ({
  getPrimeAgentLauncherFields: vi.fn(async (agentId: string, model: string, workspace: string, binaryPath: string) => ({
    fields: {
      harness: 'prime-agent',
      primeAgent: { agentId, binaryPath, provider: 'openai', workspace, contextFile: '/tmp/ctx.md' },
      model,
      unsetProviderEnv: true,
      preserveProviderEnv: ['OPENAI_API_KEY'],
    },
    paneEnv: { OPENAI_API_KEY: 'sk-runtime-test' },
  })),
}));
vi.mock('../../agents/runtime-command.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/runtime-command.js')>()),
  getProviderAuthMode: vi.fn(async () => 'api-key'),
}));

import { fakeTerminalBackend } from '../../../../tests/helpers/fake-terminal-backend.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { ownVendorForTest } from '../../fleet/__tests__/own-vendor.js';
import { registerRuntimeLivenessProbe } from '../runtime-liveness.js';
import { PrimeAgentRuntimeSync } from '../prime-agent.js';

describe('PrimeAgentRuntimeSync.spawnAgent (PAN-3668 WI-15)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-prime-rt-spawn-'));
    registerRuntimeLivenessProbe(async () => false);
  });

  afterEach(() => {
    registerRuntimeLivenessProbe(null);
    rmSync(home, { recursive: true, force: true });
  });

  it('launches through launchRuntimePane with the credential in the pane env, waits for the host, and delivers the prompt', async () => {
    const agentId = 'agent-pan-7';
    const order: string[] = [];
    const launchPane = vi.fn(async (input: { env?: Record<string, string>; harness: string; launcherScript: string }) => {
      order.push('launch');
      mkdirSync(join(home, 'agents', agentId), { recursive: true });
      writeFileSync(join(home, 'agents', agentId, 'prime-agent-session-id'), 'sid-7\n');
      return { backend: 'herdr', workspaceId: 'w', paneId: 'p', terminalId: 't', agentName: agentId } as never;
    });
    const waitReady = vi.fn(async () => { order.push('ready'); });
    const deliver = vi.fn(async () => { order.push('deliver'); return { ok: true, path: 'prime-agent' } as never; });
    const runtime = new PrimeAgentRuntimeSync({
      home: () => home,
      resolveBackend: async () => ({ name: 'herdr' }) as never,
      launchPane: launchPane as never,
      waitReady,
      deliver: deliver as never,
    });

    const agent = await runtime.spawnAgent({ agentId, workspace: join(home, 'ws'), model: 'gpt-5.4', prompt: 'hello prime' });

    expect(agent).toMatchObject({ id: agentId, sessionId: 'sid-7', runtime: 'prime-agent', model: 'gpt-5.4' });
    expect(launchPane.mock.calls[0]![0]).toMatchObject({ harness: 'prime-agent', env: { OPENAI_API_KEY: 'sk-runtime-test' } });
    expect(order).toEqual(['launch', 'ready', 'deliver']);
    expect(deliver).toHaveBeenCalledWith(agentId, 'hello prime', 'prime-agent-runtime');
    expect(tmuxCli.tmuxCreateSession).not.toHaveBeenCalled();
  });

  it('starts without the credentials of a vendor that has one writer, and keeps the key of its model (PAN-8213)', async () => {
    const odb = setupOverdeckTestDb();
    try {
      ownVendorForTest();
      const agentId = 'agent-pan-8213';
      const dir = join(home, 'agents', agentId);
      mkdirSync(dir, { recursive: true });
      mkdirSync(join(home, 'ws'));
      writeFileSync(join(dir, 'prime-agent-session-id'), 'sid-7\n');
      const backend = fakeTerminalBackend('herdr');
      const runtime = new PrimeAgentRuntimeSync({ home: () => home, resolveBackend: async () => backend, waitReady: vi.fn(async () => undefined) });
      await runtime.spawnAgent({ agentId, workspace: join(home, 'ws'), model: 'gpt-5.4', env: { GITHUB_TOKEN: 'a', COLOR: 'blue' } });
      const { argv, env } = backend.starts[0]!.spec;
      expect(argv).toContain('overdeck-launch');
      expect(env).toMatchObject({ OPENAI_API_KEY: 'sk-runtime-test', COLOR: 'blue' });
      expect(env).not.toHaveProperty('GITHUB_TOKEN');
    } finally {
      teardownOverdeckTestDb(odb);
    }
  });

  it('gives a relaunched worker the guard mode its worker.json records (PAN-6872)', async () => {
    const agentId = 'agent-pan-7-worker-1';
    vi.stubEnv('OVERDECK_HOME', home);
    try {
      const agentDir = join(home, 'agents', agentId);
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, 'prime-agent-session-id'), 'sid-7\n');
      const runtime = new PrimeAgentRuntimeSync({
        home: () => home,
        resolveBackend: async () => ({ name: 'herdr' }) as never,
        launchPane: vi.fn(async () => ({ backend: 'herdr', workspaceId: 'w', paneId: 'p', terminalId: 't', agentName: agentId })) as never,
        waitReady: vi.fn(async () => undefined),
      });

      for (const readOnly of [true, false]) {
        writeFileSync(join(agentDir, 'worker.json'), JSON.stringify({ readOnly }));
        await runtime.spawnAgent({ agentId, workspace: join(home, 'ws'), model: 'gpt-5.4' });
        expect(readFileSync(join(agentDir, 'launcher.sh'), 'utf8').includes('This worker is read-only')).toBe(readOnly);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
