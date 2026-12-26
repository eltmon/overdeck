import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  commands: [] as string[],
  determineModelCalls: [] as Array<{ model?: string; role?: string }>,
  failPushDaemon: false,
  launcherOptions: undefined as Record<string, unknown> | undefined,
  remoteFiles: new Map<string, string>(),
  getStatus: vi.fn(() => Effect.succeed('running')),
  effortConfig: {} as Record<string, unknown>,
}));

vi.mock('../../../src/lib/remote/fly-provider.js', () => ({
  createFlyProvider: () => ({
    getStatus: mocks.getStatus,
    ssh: () => Effect.succeed({ stdout: '', stderr: '', exitCode: 0 }),
  }),
}));

vi.mock('../../../src/lib/config-yaml.js', () => ({
  loadConfigSync: () => ({ config: mocks.effortConfig }),
}));

vi.mock('../../../src/lib/agents/provider-env.js', () => ({
  determineModel: (options: { model?: string; role?: string }) => {
    mocks.determineModelCalls.push(options);
    return options.model ?? 'routed-work-model';
  },
}));

vi.mock('../../../src/lib/pan-dir/record.js', () => ({
  resolveProjectForIssue: () => null,
}));

vi.mock('../../../src/lib/launcher-generator.js', () => ({
  generateLauncherScript: (options: Record<string, unknown>) => {
    mocks.launcherOptions = options;
    return '#!/bin/sh\nexec claude\n';
  },
}));

vi.mock('../../../src/lib/remote/remote-tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/remote/remote-tmux.js')>();
  const chunks = new Map<string, string>();
  return {
    ...actual,
    ensureRemoteTmuxContext: () => Promise.resolve(),
    runSsh: async (_provider: unknown, _vm: string, command: string) => {
      mocks.commands.push(command);
      if (command.includes('has-session')) {
        return { stdout: 'not-found\n', stderr: '', exitCode: 0 };
      }
      if (mocks.failPushDaemon && command.includes('new-session') && command.includes('push-daemon-')) {
        return { stdout: '', stderr: 'push daemon failed', exitCode: 1 };
      }
      const append = command.match(/printf %s '([^']*)' >> (\S+)/);
      if (append) {
        chunks.set(append[2], `${chunks.get(append[2]) ?? ''}${append[1]}`);
      }
      const decode = command.match(/base64 -d < (\S+) > (\S+)/);
      if (decode) {
        const content = Buffer.from(chunks.get(decode[1]) ?? '', 'base64').toString('utf8');
        mocks.remoteFiles.set(decode[2], content);
        return { stdout: `${Buffer.byteLength(content)}\n`, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
});

describe('remote agent provenance', () => {
  let home: string;
  let previousHome: string | undefined;
  let previousOverdeckHome: string | undefined;
  let previousYolo: string | undefined;

  beforeEach(() => {
    vi.resetModules();
    mocks.commands.length = 0;
    mocks.determineModelCalls.length = 0;
    mocks.failPushDaemon = false;
    mocks.launcherOptions = undefined;
    mocks.remoteFiles.clear();
    mocks.getStatus.mockClear();
    mocks.getStatus.mockReturnValue(Effect.succeed('running'));
    mocks.effortConfig = {};
    home = mkdtempSync(join(tmpdir(), 'remote-agent-provenance-'));
    previousHome = process.env.HOME;
    process.env.HOME = home;
    previousOverdeckHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(home, '.overdeck');
    // PAN-5151: these tests exercise provenance/consent plumbing, not
    // permission mode. The flipped default now resolves 'auto' here (no
    // config.claude in mocks.effortConfig), which spawnRemoteAgent refuses
    // for remote Fly agents — force 'bypass' so that refusal never fires.
    previousYolo = process.env.PAN_YOLO;
    process.env.PAN_YOLO = 'true';
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousOverdeckHome;
    if (previousYolo === undefined) delete process.env.PAN_YOLO;
    else process.env.PAN_YOLO = previousYolo;
    rmSync(home, { recursive: true, force: true });
  });

  it('persists and exports the accepted immediate origin', async () => {
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');
    const state = await spawnRemoteAgent({
      issueId: 'PAN-3111',
      workspace: {
        id: 'remote-pan-3111',
        issue: 'PAN-3111',
        provider: 'fly',
        vmName: 'pan-3111-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      prompt: 'implement the issue',
      model: 'claude-sonnet-4-6',
      startedBy: 'flywheel:RUN-42',
      tier: 'ephemeral',
    });

    expect(state.startedBy).toBe('flywheel:RUN-42');
    expect(mocks.launcherOptions?.extraEnvExports).toEqual([
      'export IS_SANDBOX=1',
      "export OVERDECK_AGENT_STARTED_BY='flywheel:RUN-42'",
    ]);
    const persisted = JSON.parse(readFileSync(
      join(home, '.overdeck', 'agents', state.id, 'remote-state.json'),
      'utf8',
    ));
    expect(persisted.startedBy).toBe('flywheel:RUN-42');
  });

  it('lets an explicit operator remote start proceed when planning consent is unreadable', async () => {
    const consentDir = join(home, '.overdeck', 'agents', 'planning-pan-3112');
    mkdirSync(consentDir, { recursive: true });
    writeFileSync(join(consentDir, 'auto-spawn-on-finalize.json'), '{invalid-json');
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');

    await expect(spawnRemoteAgent({
      issueId: 'PAN-3112',
      workspace: {
        id: 'remote-pan-3112',
        issue: 'PAN-3112',
        provider: 'fly',
        vmName: 'pan-3112-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:dashboard',
      tier: 'ephemeral',
    })).resolves.toMatchObject({ status: 'running' });
  });

  it('spends autonomous consent when remote setup fails after tmux accepts the session', async () => {
    const { writeAutoSpawnOnFinalizeFlag, readAutoSpawnOnFinalizeFlagAsync } = await import(
      '../../../src/lib/planning/auto-spawn-consent.js'
    );
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-3113', true);
    mocks.failPushDaemon = true;

    await expect(spawnRemoteAgent({
      issueId: 'PAN-3113',
      workspace: {
        id: 'remote-pan-3113',
        issue: 'PAN-3113',
        provider: 'fly',
        vmName: 'pan-3113-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      model: 'claude-sonnet-4-6',
      startedBy: 'flywheel:RUN-42',
      autoSpawnConsentRequired: true,
      tier: 'ephemeral',
    })).rejects.toThrow('Failed to start push daemon');

    await expect(readAutoSpawnOnFinalizeFlagAsync('PAN-3113')).resolves.toBe(false);
  });

  it('applies the consent work model when a consent-bearing remote spawn sends no model (PAN-3022)', async () => {
    const { writeAutoSpawnOnFinalizeFlag } = await import('../../../src/lib/planning/auto-spawn-consent.js');
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');
    await writeAutoSpawnOnFinalizeFlag('PAN-3115', true, { workModel: 'claude-opus-5-5' });

    const state = await spawnRemoteAgent({
      issueId: 'PAN-3115',
      workspace: {
        id: 'remote-pan-3115',
        issue: 'PAN-3115',
        provider: 'fly',
        vmName: 'pan-3115-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      startedBy: 'flywheel:RUN-42',
      autoSpawnConsentRequired: true,
      tier: 'ephemeral',
    });

    expect(mocks.determineModelCalls).toEqual([{ model: 'claude-opus-5-5', role: 'work' }]);
    expect(state.model).toBe('claude-opus-5-5');
  });

  it('exports provenance in the direct remote command without a prompt', async () => {
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');
    await spawnRemoteAgent({
      issueId: 'PAN-3112',
      workspace: {
        id: 'remote-pan-3112',
        issue: 'PAN-3112',
        provider: 'fly',
        vmName: 'pan-3112-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:dashboard',
      tier: 'ephemeral',
    });

    const launch = mocks.commands.find(command =>
      command.includes('new-session') && command.includes('agent-pan-3112'),
    );
    expect(launch).toContain('IS_SANDBOX=1 OVERDECK_AGENT_STARTED_BY=');
    expect(launch).toContain('operator:dashboard');
    expect(launch).toContain('claude --permission-mode');
  });

  it('resolves an unset model through work-role routing, never a literal', async () => {
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');
    const state = await spawnRemoteAgent({
      issueId: 'PAN-3114',
      workspace: {
        id: 'remote-pan-3114',
        issue: 'PAN-3114',
        provider: 'fly',
        vmName: 'pan-3114-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      prompt: 'implement the issue',
      startedBy: 'operator:dashboard',
      tier: 'ephemeral',
    });

    expect(mocks.determineModelCalls).toEqual([{ model: undefined, role: 'work' }]);
    expect(mocks.launcherOptions?.model).toBe('routed-work-model');
    expect(state.model).toBe('routed-work-model');
  });

  // PAN-4256: the remote work agent resolves roles.work.effort instead of
  // launching with no effort flag at all.
  it('resolves roles.work.effort and passes it as the launcher extraArgs', async () => {
    mocks.effortConfig = { roles: { work: { effort: 'medium' } } };
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');

    await spawnRemoteAgent({
      issueId: 'PAN-3116',
      workspace: {
        id: 'remote-pan-3116',
        issue: 'PAN-3116',
        provider: 'fly',
        vmName: 'pan-3116-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      prompt: 'implement the issue',
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:dashboard',
      tier: 'ephemeral',
    });

    expect(mocks.launcherOptions?.extraArgs).toBe('--effort medium');
  });

  it('appends an explicit --effort to the direct remote command without a prompt', async () => {
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');
    await spawnRemoteAgent({
      issueId: 'PAN-3117',
      workspace: {
        id: 'remote-pan-3117',
        issue: 'PAN-3117',
        provider: 'fly',
        vmName: 'pan-3117-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:dashboard',
      tier: 'ephemeral',
      effort: 'low',
    });

    const launch = mocks.commands.find(command =>
      command.includes('new-session') && command.includes('agent-pan-3117'),
    );
    expect(launch).toContain('--effort low');
  });

  it('rejects an invalid --effort before any Fly VM status call', async () => {
    const { spawnRemoteAgent } = await import('../../../src/lib/remote/remote-agents.js');

    await expect(spawnRemoteAgent({
      issueId: 'PAN-3118',
      workspace: {
        id: 'remote-pan-3118',
        issue: 'PAN-3118',
        provider: 'fly',
        vmName: 'pan-3118-vm',
        urls: {},
        created: new Date('2026-07-26T00:00:00.000Z'),
        location: 'remote',
      },
      model: 'claude-sonnet-4-6',
      startedBy: 'operator:dashboard',
      tier: 'ephemeral',
      effort: 'ultra',
    })).rejects.toThrow('Invalid effort level');

    expect(mocks.getStatus).not.toHaveBeenCalled();
  });
});
