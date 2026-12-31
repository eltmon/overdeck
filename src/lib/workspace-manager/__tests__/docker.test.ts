import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockExecAsync, mockCheckDiskFloor } = vi.hoisted(() => ({
  mockExecAsync: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  mockCheckDiskFloor: vi.fn().mockResolvedValue(null),
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    exec: vi.fn(),
  };
});

vi.mock('util', async () => {
  const actual = await vi.importActual<typeof import('util')>('util');
  return {
    ...actual,
    promisify: () => mockExecAsync,
  };
});

const mockPrepareStackNetworks = vi.hoisted(() => vi.fn(async () => ({ created: [] })));
vi.mock('../../workspace/stack-subnets.js', () => ({ prepareStackNetworks: mockPrepareStackNetworks }));
vi.mock('../../disk-floor.js', () => ({
  checkDiskFloor: mockCheckDiskFloor,
}));

describe('teardownWorkspaceDockerByName', () => {
  beforeEach(() => {
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    vi.resetModules();
  });

  async function loadTeardown() {
    const { teardownWorkspaceDockerByName } = await import(
      '../docker.js'
    );
    return teardownWorkspaceDockerByName;
  }

  it('runs docker compose down for the named project and keeps its volumes by default (PAN-5959)', async () => {
    const teardown = await loadTeardown();
    await teardown('pan-9999');

    const commands = mockExecAsync.mock.calls.map(([call]) =>
      typeof call === 'string' ? call : call.cmd,
    );
    expect(commands).toContain(
      'docker compose -p "overdeck-feature-pan-9999" down --remove-orphans',
    );
    expect(commands.some((command: string) => command.includes(' down -v'))).toBe(false);
  });

  it('deletes every volume of the project only with "all" (PAN-5959)', async () => {
    const teardown = await loadTeardown();
    await teardown('pan-9999', { wipeVolumes: 'all' });

    const commands = mockExecAsync.mock.calls.map(([call]) =>
      typeof call === 'string' ? call : call.cmd,
    );
    expect(commands).toContain(
      'docker compose -p "overdeck-feature-pan-9999" down -v --remove-orphans',
    );
  });

  it('finds a stack known only by its kept volumes when wiping them (PAN-5959)', async () => {
    // An earlier teardown without wipeVolumes removed the containers and the
    // network, so only the volume labels still name the `myn-` project.
    mockExecAsync.mockImplementation(async (command: string) => (
      command.startsWith('docker volume ls')
        ? { stdout: 'myn-feature-pan-9999\nmyn-feature-pan-99999\nmyn-feature-pan-9999-slot-1\n', stderr: '' }
        : { stdout: '', stderr: '' }
    ));
    const teardown = await loadTeardown();
    await teardown('pan-9999', { wipeVolumes: 'all' });

    const commands = mockExecAsync.mock.calls.map(([call]) =>
      typeof call === 'string' ? call : call.cmd,
    );
    expect(commands).toContain('docker compose -p "myn-feature-pan-9999" down -v --remove-orphans');
    expect(commands.some((command: string) => command.includes('"myn-feature-pan-99999"'))).toBe(false);
    expect(commands.some((command: string) => command.includes('"myn-feature-pan-9999-slot-1"'))).toBe(false);
  });

  it('does not look up volumes when keeping them (PAN-5959)', async () => {
    const teardown = await loadTeardown();
    await teardown('pan-9999');

    const commands = mockExecAsync.mock.calls.map(([call]) =>
      typeof call === 'string' ? call : call.cmd,
    );
    expect(commands.some((command: string) => command.startsWith('docker volume ls'))).toBe(false);
  });

  it('runs docker network rm for the named network', async () => {
    const teardown = await loadTeardown();
    await teardown('pan-9999');

    expect(argvCommands()).toContain('docker network rm overdeck-feature-pan-9999_devnet');
  });

  it('resolves when the network is reported not found', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (_command: string, argv?: string[]) => {
      if (Array.isArray(argv) && argv[1] === 'rm') {
        throw new Error('Error response from daemon: No such network: overdeck-feature-pan-9999_devnet');
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardown('pan-9999');
    expect(result.steps).toContain('Docker network overdeck-feature-pan-9999_devnet already absent');
    expect(result.networkRemoved).toBe(true);
  });

  it('returns networkRemoved:true when the network is absent from docker network ls', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (command: string) => {
      if (command.includes('docker network ls')) {
        return {
          stdout: 'bridge\nhost\noverdeck-feature-pan-other_devnet\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardown('pan-9999');
    expect(result.networkRemoved).toBe(true);
  });

  it('returns networkRemoved:false when the network is still listed', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (command: string) => {
      if (command.includes('docker network ls')) {
        return {
          stdout: 'bridge\noverdeck-feature-pan-9999_devnet\nhost\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardown('pan-9999');
    expect(result.networkRemoved).toBe(false);
  });

  it('carries the actual remaining network names on the result (PAN-3049)', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (command: string) => {
      if (command.includes('docker network ls')) {
        return {
          stdout: 'bridge\nmyn-feature-min-901_devnet\nhost\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardown('min-901');
    expect(result.networkRemoved).toBe(false);
    expect(result.remainingNetworks).toEqual(['myn-feature-min-901_devnet']);
  });

  it('omits remainingNetworks when the network is fully removed', async () => {
    const teardown = await loadTeardown();
    const result = await teardown('pan-9999');
    expect(result.networkRemoved).toBe(true);
    expect(result.remainingNetworks).toBeUndefined();
  });

  it('only emits project-scoped or network-scoped docker commands and never prunes', async () => {
    const teardown = await loadTeardown();
    await teardown('pan-9999');

    // execAsync(shellString) and execFileAsync('docker', argv) both land here.
    const commands = mockExecAsync.mock.calls.map(([first, second]) =>
      Array.isArray(second) ? [first, ...second].join(' ') : first,
    );

    for (const command of commands) {
      expect(command).toMatch(
        /docker (compose -p "overdeck-feature-pan-9999"|network (rm|ls)|ps -a --filter network|ps -a --format|rm -f)/,
      );
      expect(command).not.toMatch(/docker network prune/);
      expect(command).not.toMatch(/docker system prune/);
    }
  });

  it('tears down stacks under any project prefix discovered from live networks', async () => {
    const teardown = await loadTeardown();
    let networkListCalls = 0;
    mockExecAsync.mockImplementation(async (command: string) => {
      if (command.includes('docker network ls')) {
        networkListCalls += 1;
        // First call is discovery; final call is post-teardown verification.
        return {
          stdout: networkListCalls === 1
            ? 'bridge\nmyn-feature-min-9999_devnet\nhost\n'
            : 'bridge\nhost\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardown('min-9999');

    const commands = argvCommands();
    expect(commands).toContain(
      'docker compose -p "myn-feature-min-9999" down --remove-orphans',
    );
    expect(commands).toContain('docker network rm myn-feature-min-9999_devnet');
    expect(result.networkRemoved).toBe(true);
  });

  it('force-removes containers still attached to the network when compose down fails', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (command: string, argv?: string[]) => {
      if (command.includes('docker compose') && command.includes('down')) {
        throw new Error('no configuration file provided: not found');
      }
      if (Array.isArray(argv) && argv[0] === 'ps') {
        return { stdout: 'abc123\toverdeck-feature-pan-9999\ndef456\toverdeck-feature-pan-9999\n', stderr: '' };
      }
      if (command.includes('docker network ls')) {
        return { stdout: 'bridge\nhost\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardown('pan-9999');

    expect(argvCommands()).toContain('docker rm -f abc123 def456');
    expect(result.steps.some((s) => s.includes('Removed 2 container(s)'))).toBe(true);
    expect(result.networkRemoved).toBe(true);
  });

  it('disconnects foreign containers (shared traefik) instead of removing them', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (command: string, argv?: string[]) => {
      if (Array.isArray(argv) && argv[0] === 'ps') {
        // One container from this stack, plus traefik (different compose project).
        return { stdout: 'abc123\toverdeck-feature-pan-9999\ntrf999\toverdeck-infra\n', stderr: '' };
      }
      if (command.includes('docker network ls')) {
        return { stdout: 'bridge\nhost\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await teardown('pan-9999');

    const commands = argvCommands();
    expect(commands).toContain('docker rm -f abc123');
    expect(commands).toContain('docker network disconnect -f overdeck-feature-pan-9999_devnet trf999');
    expect(commands.some((c) => c.includes('rm -f') && c.includes('trf999'))).toBe(false);
  });

  it('does not run docker rm when no containers are attached to the network', async () => {
    const teardown = await loadTeardown();
    mockExecAsync.mockImplementation(async (command: string) => {
      if (command.includes('docker network ls')) {
        return { stdout: 'bridge\nhost\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await teardown('pan-9999');

    expect(argvCommands().some((c) => c.includes('docker rm'))).toBe(false);
  });

  it('includes a human-readable step log', async () => {
    const teardown = await loadTeardown();
    const result = await teardown('pan-9999');

    expect(result.steps.length).toBeGreaterThanOrEqual(3);
    expect(result.steps.some((s) => s.includes('Stopped Docker stack'))).toBe(true);
    expect(result.steps.some((s) => s.includes('network'))).toBe(true);
    expect(result.steps.some((s) => s.includes('Verified network') || s.includes('still present'))).toBe(true);
  });
});

function argvCommands(): string[] {
  return mockExecAsync.mock.calls.map(([first, second]) =>
    Array.isArray(second) ? [first, ...second].join(' ') : String(first),
  );
}

describe('removeComposeProjectNetworks (PAN-3900)', () => {
  beforeEach(() => {
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    vi.resetModules();
  });

  async function loadRemove() {
    const { removeComposeProjectNetworks } = await import('../docker.js');
    return removeComposeProjectNetworks;
  }

  function mockDocker(handler: (argv: string[]) => { stdout: string } | Error) {
    mockExecAsync.mockImplementation(async (cmd: string, argv?: string[]) => {
      if (cmd !== 'docker' || !Array.isArray(argv)) return { stdout: '', stderr: '' };
      const out = handler(argv);
      if (out instanceof Error) throw out;
      return { ...out, stderr: '' };
    });
  }

  it('lists networks by the exact compose project label and removes each one', async () => {
    const remove = await loadRemove();
    mockDocker((argv) => {
      if (argv[0] === 'network' && argv[1] === 'ls') {
        return { stdout: 'overdeck-feature-pan-9999_devnet\noverdeck-feature-pan-9999_default\n' };
      }
      return { stdout: '' };
    });

    const result = await remove('overdeck-feature-pan-9999');

    const commands = argvCommands();
    expect(commands).toContain(
      'docker network ls --filter label=com.docker.compose.project=overdeck-feature-pan-9999 --format {{.Name}}',
    );
    expect(commands).toContain('docker network rm overdeck-feature-pan-9999_devnet');
    expect(commands).toContain('docker network rm overdeck-feature-pan-9999_default');
    expect(result.removed).toEqual(['overdeck-feature-pan-9999_devnet', 'overdeck-feature-pan-9999_default']);
    expect(result.remaining).toEqual([]);
  });

  it('disconnects a foreign container (traefik) and never removes it', async () => {
    const remove = await loadRemove();
    mockDocker((argv) => {
      if (argv[0] === 'network' && argv[1] === 'ls') return { stdout: 'overdeck-feature-pan-9999_devnet\n' };
      if (argv[0] === 'ps') return { stdout: 'trf999\toverdeck-infra\nabc123\toverdeck-feature-pan-9999\n' };
      return { stdout: '' };
    });

    await remove('overdeck-feature-pan-9999');

    const commands = argvCommands();
    expect(commands).toContain('docker network disconnect -f overdeck-feature-pan-9999_devnet trf999');
    expect(commands).toContain('docker rm -f abc123');
    expect(commands.some((c) => c.includes('rm -f') && c.includes('trf999'))).toBe(false);
    expect(commands).toContain('docker network rm overdeck-feature-pan-9999_devnet');
  });

  it('reports a network docker refuses to remove as remaining', async () => {
    const remove = await loadRemove();
    mockDocker((argv) => {
      if (argv[0] === 'network' && argv[1] === 'ls') return { stdout: 'myn-feature-min-1_devnet\n' };
      if (argv[0] === 'network' && argv[1] === 'rm') return new Error('error: network has active endpoints');
      return { stdout: '' };
    });

    const result = await remove('myn-feature-min-1');
    expect(result.remaining).toEqual(['myn-feature-min-1_devnet']);
    expect(result.removed).toEqual([]);
  });

  it('touches nothing when no network carries the project label', async () => {
    const remove = await loadRemove();
    const result = await remove('overdeck-feature-pan-9999');
    const commands = argvCommands();
    expect(commands.filter((c) => c.includes('network rm') || c.includes('rm -f'))).toEqual([]);
    expect(result.removed).toEqual([]);
  });

  it('also removes a network named by the caller, once, when it carries no label (PAN-8174)', async () => {
    const remove = await loadRemove();
    mockDocker((argv) => {
      if (argv[0] === 'network' && argv[1] === 'ls') return { stdout: 'p_default\n' };
      if (argv[0] === 'ps') return { stdout: 'trf999\toverdeck-infra\n' };
      return { stdout: '' };
    });

    const result = await remove('p', { alsoNamed: ['p_devnet', 'p_default'] });

    expect(argvCommands().filter((c) => c.includes('network rm'))).toEqual(['docker network rm p_devnet', 'docker network rm p_default']);
    expect(argvCommands()).toContain('docker network disconnect -f p_devnet trf999');
    expect(result).toMatchObject({ removed: ['p_devnet', 'p_default'], remaining: [] });
    expect(result.unlisted).toBeUndefined();
  });

  it('says when Docker could not list the networks (PAN-8174)', async () => {
    const remove = await loadRemove();
    mockDocker((argv) => (argv[0] === 'network' && argv[1] === 'ls' ? new Error('daemon gone') : { stdout: '' }));

    expect(await remove('p')).toMatchObject({ removed: [], remaining: [], unlisted: 'daemon gone' });
    expect(await remove('p', { alsoNamed: ['p_devnet'] })).toMatchObject({ removed: ['p_devnet'], unlisted: 'daemon gone' });
  });
});

describe('teardownWorkspaceDockerByName removes labeled non-devnet networks (PAN-3900)', () => {
  beforeEach(() => {
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    vi.resetModules();
  });

  it('removes the project _default network found by label', async () => {
    const { teardownWorkspaceDockerByName } = await import('../docker.js');
    mockExecAsync.mockImplementation(async (cmd: string, argv?: string[]) => {
      if (cmd === 'docker' && Array.isArray(argv) && argv[0] === 'network' && argv[1] === 'ls'
        && argv.includes('label=com.docker.compose.project=overdeck-feature-pan-9999')) {
        return { stdout: 'overdeck-feature-pan-9999_default\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await teardownWorkspaceDockerByName('pan-9999');

    const commands = argvCommands();
    expect(commands).toContain('docker network rm overdeck-feature-pan-9999_default');
    expect(result.networkRemoved).toBe(true);
    // PAN-8174: one pass over the networks, with the unlabelled `_devnet` in it.
    expect(commands.filter((c) => c === 'docker network rm overdeck-feature-pan-9999_devnet')).toHaveLength(1);
    expect(commands.filter((c) => c.startsWith('docker network ls --filter label='))).toHaveLength(1);
  });
});

describe('stopWorkspaceDocker keeps volumes unless wipeVolumes is set (PAN-5956)', () => {
  let workspacePath: string;

  beforeEach(() => {
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    vi.resetModules();
    workspacePath = join(mkdtempSync(join(tmpdir(), 'pan-5956-')), 'feature-pan-9999');
  });

  afterEach(() => {
    rmSync(join(workspacePath, '..'), { recursive: true, force: true });
  });

  function withComposeFile(): void {
    mkdirSync(join(workspacePath, '.devcontainer'), { recursive: true });
    writeFileSync(
      join(workspacePath, '.devcontainer', 'docker-compose.devcontainer.yml'),
      'name: overdeck-feature-pan-9999\nservices:\n  app:\n    image: alpine\n',
    );
  }

  function withOrphanedContainer(): void {
    mkdirSync(workspacePath, { recursive: true });
    const configFiles = join(workspacePath, '.devcontainer', 'docker-compose.devcontainer.yml');
    mockExecAsync.mockImplementation(async (command: string) => (
      command.startsWith('docker ps -a --format')
        ? { stdout: `abc123|${configFiles}\n`, stderr: '' }
        : { stdout: '', stderr: '' }
    ));
  }

  async function loadStop() {
    const { stopWorkspaceDocker } = await import('../docker.js');
    return stopWorkspaceDocker;
  }

  /** The argv of every `docker compose ... down` call. */
  function composeDownCalls(): string[][] {
    return mockExecAsync.mock.calls
      .filter(([first, second]) => first === 'docker' && Array.isArray(second) && second[0] === 'compose' && second.includes('down'))
      .map(([, second]) => second as string[]);
  }

  function rootFileSweeps(): string[] {
    return mockExecAsync.mock.calls
      .map(([first]) => String(first))
      .filter((command) => command.includes('find /workspace -user root -delete'));
  }

  it('compose files present, default: runs down without -v, with --profile ui before down, and keeps the workspace files', async () => {
    withComposeFile();
    const stop = await loadStop();
    await stop(workspacePath, 'pan-9999');

    const calls = composeDownCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--remove-orphans');
    expect(calls[0]).not.toContain('-v');
    expect(calls[0]).not.toContain('--volumes');
    expect(calls[0].indexOf('--profile')).toBeGreaterThanOrEqual(0);
    expect(calls[0][calls[0].indexOf('--profile') + 1]).toBe('ui');
    expect(calls[0].indexOf('--profile')).toBeLessThan(calls[0].indexOf('down'));
    expect(rootFileSweeps()).toEqual([]);
  });

  it('compose files present, "all": runs down -v, with --profile ui before down, and sweeps root-owned files', async () => {
    withComposeFile();
    const stop = await loadStop();
    await stop(workspacePath, 'pan-9999', { wipeVolumes: 'all' });

    const calls = composeDownCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.arrayContaining(['down', '-v', '--remove-orphans']));
    expect(calls[0].indexOf('--profile')).toBeGreaterThanOrEqual(0);
    expect(calls[0][calls[0].indexOf('--profile') + 1]).toBe('ui');
    expect(calls[0].indexOf('--profile')).toBeLessThan(calls[0].indexOf('down'));
    expect(rootFileSweeps()).toHaveLength(1);
  });

  it('orphaned containers, default: runs down by project name without -v', async () => {
    withOrphanedContainer();
    const stop = await loadStop();
    const result = await stop(workspacePath, 'pan-9999');

    expect(result.containersFound).toBe(true);
    const calls = composeDownCalls();
    expect(calls).toEqual([['compose', '-p', 'overdeck-feature-pan-9999', 'down', '--remove-orphans']]);
    expect(rootFileSweeps()).toEqual([]);
  });

  it('orphaned containers, "all": runs down -v by project name', async () => {
    withOrphanedContainer();
    const stop = await loadStop();
    await stop(workspacePath, 'pan-9999', { wipeVolumes: 'all' });

    expect(composeDownCalls()).toEqual([['compose', '-p', 'overdeck-feature-pan-9999', 'down', '-v', '--remove-orphans']]);
  });
});

describe("'caches' (PAN-7308): the workspace goes, a database stays", () => {
  const project = 'overdeck-feature-pan-9999';
  let root: string;
  let calls: string[];

  beforeEach(() => {
    vi.resetModules();
    root = mkdtempSync(join(tmpdir(), 'pan-7308-'));
    vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
    calls = [];
    let up = true;
    mockExecAsync.mockReset();
    mockExecAsync.mockImplementation(async (command: string, args?: unknown) => {
      const line = Array.isArray(args) ? [command, ...args].join(' ') : command;
      calls.push(line);
      if (line.includes(' down ')) up = false;
      if (line.startsWith('docker ps -a -q --no-trunc')) return { stdout: up ? 'c1\nc2\n' : '' };
      if (line.startsWith('docker inspect')) {
        return { stdout: JSON.stringify([['postgres:16', 'pgdata', '/var/lib/postgresql/data'], ['app', 'node_modules', '/work/node_modules']].map(([Image, label, Destination]) => ({
          Config: { Image, Labels: { 'com.docker.compose.project': project } }, Mounts: [{ Type: 'volume', Name: `${project}_${label}`, Destination }],
        }))) };
      }
      if (line.startsWith('docker volume ls') && line.includes('{{.Name}}')) return { stdout: ['pgdata', 'node_modules'].map((label) => `${project}_${label}\t${project}\t${label}`).join('\n') };
      return { stdout: '', stderr: '' };
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  const stop = async () => {
    const path = join(root, 'feature-pan-9999');
    mkdirSync(join(path, '.devcontainer'), { recursive: true });
    writeFileSync(join(path, '.devcontainer', 'docker-compose.devcontainer.yml'), `name: ${project}\nservices: {}\n`);
    return (await import('../docker.js')).stopWorkspaceDocker(path, 'pan-9999', { wipeVolumes: 'caches' });
  };
  const byName = async () => (await import('../docker.js')).teardownWorkspaceDockerByName('pan-9999', { wipeVolumes: 'caches' });

  it.each([['with its folder', stop], ['by name', byName]])('%s: asks what is in the volumes before it takes the stack down, and removes only the cache', async (_name, teardown) => {
    const { keptVolumes } = await teardown();
    const at = (part: string) => calls.findIndex((line) => line.includes(part));
    expect(at('docker inspect')).toBeGreaterThanOrEqual(0);
    expect(at('docker inspect')).toBeLessThan(at(' down '));
    expect(calls.filter((line) => /down -v|--volumes|prune/.test(line))).toEqual([]);
    expect(calls.filter((line) => line.startsWith('docker volume rm'))).toEqual([`docker volume rm ${project}_node_modules`]);
    expect(at('docker volume rm')).toBeGreaterThan(at(' down '));
    expect(keptVolumes).toMatchObject([{ volume: `${project}_pgdata`, issueId: 'PAN-9999', what: 'Postgres data' }]);
  });

  it('"all" says that a kept volume is deleted only when it is gone', async () => {
    await stop();
    const emit = vi.fn(async (_entry: { message: string }) => true);
    vi.doMock('../../activity-logger.js', () => ({ emitActivityEntryPortable: emit }));
    try {
      const { listKeptVolumes } = await import('../kept-volumes.js');
      const all = async () => (await import('../docker.js')).teardownWorkspaceDockerByName('pan-9999', { wipeVolumes: 'all' });
      await all(); // The volume is still listed: `down -v` failed.
      expect(emit).not.toHaveBeenCalled();
      expect(await listKeptVolumes()).toHaveLength(1);

      mockExecAsync.mockImplementation(async (command: string) => ({ stdout: command.startsWith('docker volume ls --filter') ? `${project}\n` : '', stderr: '' }));
      await all();
      expect(emit.mock.calls.map(([entry]) => entry.message)).toEqual([expect.stringMatching(/^Deleted the Postgres data of PAN-9999 .*its workspace was deleted with all data$/)]);
      expect(await listKeptVolumes()).toEqual([]);
    } finally { vi.doUnmock('../../activity-logger.js'); }
  });

  it('a second clean-up, with the containers gone, still deletes no database', async () => {
    await stop();
    calls = [];
    await byName();
    expect(calls.filter((line) => /volume rm .*pgdata|down -v/.test(line))).toEqual([]);
  });
});

describe('workspaceComposeArgs (PAN-6449 ui-profile-helpers.ac1)', () => {
  it('includes --profile ui after -p when ui is true', async () => {
    const { workspaceComposeArgs } = await import('../docker.js');
    expect(workspaceComposeArgs(['F'], 'p', { ui: true })).toEqual([
      'compose', '-f', 'F', '-p', 'p', '--profile', 'ui',
    ]);
  });

  it('omits --profile entirely when ui is false', async () => {
    const { workspaceComposeArgs } = await import('../docker.js');
    const args = workspaceComposeArgs(['F'], 'p', { ui: false });
    expect(args).not.toContain('--profile');
    expect(args).toEqual(['compose', '-f', 'F', '-p', 'p']);
  });

  it('omits -p when projectName is null', async () => {
    const { workspaceComposeArgs } = await import('../docker.js');
    expect(workspaceComposeArgs(['F'], null, { ui: true })).toEqual([
      'compose', '-f', 'F', '--profile', 'ui',
    ]);
  });
});

describe('workspaceStackActionArgs (PAN-6449 stack-action-args.ac1)', () => {
  it('returns the ui-profile prefix followed by stop', async () => {
    const { workspaceStackActionArgs } = await import('../docker.js');
    expect(workspaceStackActionArgs('stop', 'F', 'P')).toEqual([
      'compose', '-f', 'F', '-p', 'P', '--profile', 'ui', 'stop',
    ]);
  });

  it('returns the same prefix followed by restart', async () => {
    const { workspaceStackActionArgs } = await import('../docker.js');
    expect(workspaceStackActionArgs('restart', 'F', 'P')).toEqual([
      'compose', '-f', 'F', '-p', 'P', '--profile', 'ui', 'restart',
    ]);
  });

  it('returns the same prefix followed by start (review fix: restarting existing containers before a wake)', async () => {
    const { workspaceStackActionArgs } = await import('../docker.js');
    expect(workspaceStackActionArgs('start', 'F', 'P')).toEqual([
      'compose', '-f', 'F', '-p', 'P', '--profile', 'ui', 'start',
    ]);
  });
});

describe('readWorkspaceUiServices (PAN-6449 ui-profile-helpers.ac2)', () => {
  beforeEach(() => {
    mockExecAsync.mockReset();
    vi.resetModules();
  });

  it('returns the services present only under --profile ui', async () => {
    mockExecAsync.mockImplementation(async (_cmd: string, argv: string[]) => {
      if (argv.includes('--profile')) return { stdout: 'api\nfrontend\nserver\n', stderr: '' };
      return { stdout: 'api\n', stderr: '' };
    });
    const { readWorkspaceUiServices } = await import('../docker.js');

    const services = await readWorkspaceUiServices('/ws/.devcontainer/docker-compose.yml', 'overdeck-feature-pan-1');

    expect(services).toEqual(['frontend', 'server']);
  });

  it('returns [] when both lists match', async () => {
    mockExecAsync.mockResolvedValue({ stdout: 'api\n', stderr: '' });
    const { readWorkspaceUiServices } = await import('../docker.js');

    const services = await readWorkspaceUiServices('/ws/.devcontainer/docker-compose.yml', 'overdeck-feature-pan-1');

    expect(services).toEqual([]);
  });

  it('returns null when a docker call rejects', async () => {
    mockExecAsync.mockRejectedValue(new Error('docker compose config failed'));
    const { readWorkspaceUiServices } = await import('../docker.js');

    const services = await readWorkspaceUiServices('/ws/.devcontainer/docker-compose.yml', 'overdeck-feature-pan-1');

    expect(services).toBeNull();
  });
});

describe('startWorkspaceUiProfile (PAN-6449 ui-profile-helpers.ac3)', () => {
  beforeEach(() => {
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mockCheckDiskFloor.mockReset();
    mockCheckDiskFloor.mockResolvedValue(null);
    vi.resetModules();
  });

  it('calls docker compose up -d --build with -p and --profile ui', async () => {
    const { startWorkspaceUiProfile } = await import('../docker.js');

    const result = await startWorkspaceUiProfile('/ws/.devcontainer/docker-compose.yml', 'overdeck-feature-pan-1');

    expect(result).toEqual({ ok: true });
    expect(mockExecAsync).toHaveBeenCalledWith(
      'docker',
      ['compose', '-f', '/ws/.devcontainer/docker-compose.yml', '-p', 'overdeck-feature-pan-1', '--profile', 'ui', 'up', '-d', '--build'],
      expect.objectContaining({ cwd: '/ws/.devcontainer', timeout: 600000 }),
    );
  });

  it('returns {ok:false} without throwing when the docker call rejects', async () => {
    mockExecAsync.mockRejectedValue(new Error('compose up failed'));
    const { startWorkspaceUiProfile } = await import('../docker.js');

    const result = await startWorkspaceUiProfile('/ws/.devcontainer/docker-compose.yml', 'overdeck-feature-pan-1');

    expect(result).toEqual({ ok: false, error: 'compose up failed' });
  });

  it('refuses an invalid project name without calling docker', async () => {
    const { startWorkspaceUiProfile } = await import('../docker.js');

    const result = await startWorkspaceUiProfile('/ws/.devcontainer/docker-compose.yml', 'Invalid Name!');

    expect(result).toEqual({ ok: false, error: 'invalid compose project name' });
    expect(mockExecAsync).not.toHaveBeenCalled();
  });

  it('refuses a below-floor disk without calling docker', async () => {
    mockCheckDiskFloor.mockResolvedValue('Disk low — new workspace starts are held: only 2.0 GiB free');
    const { startWorkspaceUiProfile } = await import('../docker.js');

    const result = await startWorkspaceUiProfile('/ws/.devcontainer/docker-compose.yml', 'overdeck-feature-pan-1');

    expect(result).toEqual({ ok: false, error: 'Disk low — new workspace starts are held: only 2.0 GiB free' });
    expect(mockExecAsync).not.toHaveBeenCalled();
  });
});

describe('startWorkspaceStack (PAN-8174)', () => {
  const COMPOSE = '/ws/.devcontainer/docker-compose.yml';

  beforeEach(() => {
    mockExecAsync.mockReset();
    mockExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mockCheckDiskFloor.mockReset();
    mockCheckDiskFloor.mockResolvedValue(null);
    mockPrepareStackNetworks.mockClear();
    vi.resetModules();
  });

  it('prepares the networks, then runs up -d without a build and without a profile', async () => {
    const { startWorkspaceStack } = await import('../docker.js');

    expect(await startWorkspaceStack(COMPOSE, 'myn-feature-min-1')).toEqual({ ok: true });

    expect(mockPrepareStackNetworks).toHaveBeenCalledWith({ composeFile: COMPOSE, projectName: 'myn-feature-min-1' });
    expect(mockExecAsync).toHaveBeenCalledExactlyOnceWith(
      'docker', ['compose', '-f', COMPOSE, '-p', 'myn-feature-min-1', 'up', '-d'], expect.objectContaining({ cwd: '/ws/.devcontainer' }),
    );
    expect(mockPrepareStackNetworks.mock.invocationCallOrder[0]).toBeLessThan(mockExecAsync.mock.invocationCallOrder[0]!);
  });

  it('refuses an invalid name or a full disk before it touches docker, and reports a failed up', async () => {
    const { startWorkspaceStack } = await import('../docker.js');
    expect(await startWorkspaceStack(COMPOSE, 'Invalid Name!')).toEqual({ ok: false, error: 'invalid compose project name' });
    mockCheckDiskFloor.mockResolvedValueOnce('Disk low');
    expect(await startWorkspaceStack(COMPOSE, 'myn-feature-min-1')).toEqual({ ok: false, error: 'Disk low' });
    expect(mockPrepareStackNetworks).not.toHaveBeenCalled();
    expect(mockExecAsync).not.toHaveBeenCalled();

    mockExecAsync.mockRejectedValue(new Error('compose up failed'));
    expect(await startWorkspaceStack(COMPOSE, 'myn-feature-min-1')).toEqual({ ok: false, error: 'compose up failed' });
  });
});
