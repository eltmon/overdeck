/**
 * PAN-8174: a whole workspace rebuild against one in-memory Docker whose
 * address pool is full. Everything between `rebuildWorkspaceStack` and the
 * `docker` argument lists is the real code: the subnet preparation, the
 * eviction and the release of the networks.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const POOL_FULL = 'Error response from daemon: all predefined address pools have been fully subnetted';
const OVERLAP = 'Error response from daemon: invalid pool request: Pool overlaps with other one on this address space';

interface FakeNetwork { name: string; subnet: string; project: string; key: string }
interface FakeContainer { id: string; name: string; state: string; project: string; service: string; networks: Set<string> }

/** The part of Docker that a rebuild and an eviction use. */
class FakeDocker {
  networks: FakeNetwork[] = [];
  containers: FakeContainer[] = [];
  calls: string[][] = [];
  /** Free places in the default address pool. */
  freePlaces = 0;
  /** False: every `--subnet` is refused, as on a host whose routes cover our ranges. */
  ownSubnets = true;
  /** Exit code of a `down` that leaves a network behind. */
  downExit = 0;

  run(args: string[]): string {
    this.calls.push(args);
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    const verb = args.slice(0, 2).join(' ');
    if (args[0] === 'compose') return this.compose(args, after('-p'));
    if (verb === 'network ls') {
      if (args.includes('-q')) return this.networks.map((network) => network.name).join('\n');
      const project = args.find((arg) => arg.startsWith('label='))?.split('=').at(-1);
      return this.networks.filter((network) => project === undefined || network.project === project).map((network) => network.name).join('\n');
    }
    if (verb === 'network inspect') {
      return this.networks.filter((network) => args.includes(network.name)).map((network) => JSON.stringify({
        Name: network.name,
        Labels: { 'com.docker.compose.project': network.project, 'com.docker.compose.network': network.key },
        IPAM: { Config: [{ Subnet: network.subnet }] },
        Containers: Object.fromEntries(this.containers
          .filter((container) => container.state === 'running' && container.networks.has(network.name))
          .map((container) => [container.id, { Name: container.name }])),
      })).join('\n');
    }
    if (verb === 'network create') return this.createNetwork(args, after('--subnet'));
    if (verb === 'network disconnect') {
      this.containers.find((container) => container.id === args.at(-1))?.networks.delete(args.at(-2)!);
      return '';
    }
    if (verb === 'network rm') return this.removeNetwork(args[2]);
    if (args[0] === 'rm') {
      this.containers = this.containers.filter((container) => !args.includes(container.id));
      return '';
    }
    if (args[0] === 'ps') {
      const network = args.find((arg) => arg.startsWith('network='))?.slice('network='.length);
      return this.containers
        .filter((container) => network === undefined || container.networks.has(network))
        .map((container) => (network === undefined
          ? [container.id, container.name, container.state, container.project, container.service]
          : [container.id, container.project]).join('\t'))
        .join('\n');
    }
    if (args[0] === 'inspect') {
      return this.containers.filter((container) => args.includes(container.id)).map((container) => `/${container.name}\t2026-12-12T08:00:00Z`).join('\n');
    }
    throw new Error(`the fake Docker does not know: docker ${args.join(' ')}`);
  }

  addStack(project: string, state: string, subnet: string): void {
    this.networks.push({ name: `${project}_devnet`, subnet, project, key: 'devnet' });
    this.containers.push({ id: `${project}-id`, name: `${project}-dev-1`, state, project, service: 'dev', networks: new Set([`${project}_devnet`]) });
  }

  private createNetwork(args: string[], subnet: string): string {
    const name = args.at(-1)!;
    if (this.networks.some((network) => network.name === name)) throw new Error(`network with name ${name} already exists`);
    if (!this.ownSubnets) throw new Error(OVERLAP);
    const label = (key: string) => args.find((arg) => arg.startsWith(`${key}=`))?.split('=')[1] ?? '';
    this.networks.push({ name, subnet, project: label('com.docker.compose.project'), key: label('com.docker.compose.network') });
    return name;
  }

  private removeNetwork(name: string): string {
    if (this.containers.some((container) => container.networks.has(name))) throw new Error(`network ${name} has active endpoints`);
    const network = this.networks.find((candidate) => candidate.name === name);
    if (!network) throw new Error(`network ${name} not found`);
    this.networks = this.networks.filter((candidate) => candidate !== network);
    if (network.subnet.startsWith('172.')) this.freePlaces += 1;
    return name;
  }

  private compose(args: string[], project: string): string {
    const devnet = `${project}_devnet`;
    if (args.includes('config')) return JSON.stringify({ name: project, networks: { devnet: { name: devnet, ipam: {} } } });
    if (args.includes('down')) {
      this.containers = this.containers.filter((container) => container.project !== project);
      try {
        this.removeNetwork(devnet);
      } catch (error) {
        const held = this.networks.some((network) => network.name === devnet);
        if (held && this.downExit !== 0) throw new Error(`Network ${devnet} Resource is still in use`, { cause: error });
      }
      return '';
    }
    if (args.includes('up')) {
      if (!this.networks.some((network) => network.name === devnet)) {
        if (this.freePlaces === 0) throw new Error(`failed to create network ${devnet}: ${POOL_FULL}`);
        this.freePlaces -= 1;
        this.networks.push({ name: devnet, subnet: '172.30.0.0/16', project, key: 'devnet' });
      }
      this.containers.push({ id: `${project}-id`, name: `${project}-dev-1`, state: 'running', project, service: 'dev', networks: new Set([devnet]) });
      return '';
    }
    throw new Error(`the fake Docker does not know: docker ${args.join(' ')}`);
  }
}

const mocks = vi.hoisted(() => ({
  root: '',
  run: null as null | ((args: string[]) => string),
  panes: vi.fn(),
  emit: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (_file: string, args: string[], _options: unknown, callback: (error: Error | null, result?: unknown) => void) => {
    try {
      callback(null, { stdout: mocks.run!(args), stderr: '' });
    } catch (error) {
      callback(error as Error);
    }
  },
}));
vi.mock('../../spawn-helper/client.js', () => ({
  execFileRead: async (_file: string, args: string[]) => ({ stdout: mocks.run!(args), stderr: '' }),
}));
vi.mock('../../host-tools.js', () => ({ resolveHostTool: () => 'docker', noteHostToolSpawnFailed: () => {} }));
vi.mock('../../docker-bridge-pool.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../docker-bridge-pool.js')>()),
  readDockerDaemonPools: async () => null,
}));
vi.mock('../../terminal-backends/inventory.js', () => ({ listLiveAgentPanes: mocks.panes }));
vi.mock('../stack-merge-run.js', () => ({ readMergeSlotHolders: () => new Set(), issueMerging: () => false }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: mocks.emit }));
vi.mock('../../disk-floor.js', () => ({
  checkDiskFloor: async () => null,
  reserveDiskFloor: async () => ({ ok: true, reservation: { release: async () => {} } }),
}));
vi.mock('../disk-cost.js', () => ({
  estimateWorkspaceDiskCost: async () => ({ hostBytes: 1, stackBytes: 1, hostSource: 'measured', stackSource: 'measured' }),
  invalidateWorkspaceDiskCostMemo: () => {},
}));
vi.mock('../../cloister/issue-closed.js', () => ({ isIssueClosed: async () => false }));
vi.mock('../../cloister/pr-facts.js', () => ({ getPrFacts: async () => ({ merged: false }) }));
vi.mock('../../projects.js', () => {
  const config = () => ({ name: 'tst', path: mocks.root, workspace: { workspaces_dir: 'workspaces', docker: { compose_template: 'infra/template' } } });
  return {
    resolveProjectFromIssueSync: () => ({ projectKey: 'tst', projectPath: mocks.root }),
    getProjectSync: config,
  };
});
vi.mock('../../docker-stats.js', () => ({
  getCachedDockerContainerLifecycleObservedAt: () => null,
  getCachedDockerContainerLifecycleSnapshot: () => [],
  recordDockerContainerLifecycleSnapshot: () => {},
}));
vi.mock('../stack-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stack-health.js')>()),
  collectDockerContainerLifecycleSnapshot: () => Effect.succeed([]),
  listDockerContainersSince: async () => ({ containers: [], beganAt: '' }),
}));
vi.mock('../traefik-connect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../traefik-connect.js')>()),
  reconcileTraefikNetworks: async () => [],
}));
vi.mock('../rebuild-bind-mounts.js', () => ({ repairWorkspaceBindMounts: async () => {} }));
vi.mock('../ensure-devcontainer.js', () => ({
  ensureDevcontainer: ({ workspacePath }: { workspacePath: string }) => {
    writeCompose(workspacePath, STARTING);
    return { step: { success: true } };
  },
}));

import { readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { rebuildWorkspaceStack } from '../rebuild-stack.js';
import { restoreReclaimedStack } from '../stack-restore.js';

const STARTING = 'tst-feature-tst-1';
const STOPPED = 'tst-feature-tst-2';

let docker: FakeDocker;
const workspaceOf = (project: string) => join(mocks.root, 'workspaces', project.replace(/^tst-/, ''));

function writeCompose(workspacePath: string, project: string): void {
  mkdirSync(join(workspacePath, '.devcontainer'), { recursive: true });
  writeFileSync(join(workspacePath, '.devcontainer', 'docker-compose.devcontainer.yml'), `name: ${project}\nservices: {}\n`);
}

const upCalls = () => docker.calls.filter((args) => args[0] === 'compose' && args.includes('up'));
const downProjects = () => docker.calls.filter((args) => args.includes('down')).map((args) => args[args.indexOf('-p') + 1]);
const networkNames = () => docker.networks.map((network) => network.name);

beforeEach(() => {
  mocks.root = mkdtempSync(join(tmpdir(), 'pan-8174-'));
  vi.stubEnv('OVERDECK_HOME', join(mocks.root, 'home'));
  writeCompose(workspaceOf(STARTING), STARTING);
  writeCompose(workspaceOf(STOPPED), STOPPED);

  docker = new FakeDocker();
  docker.networks.push({ name: 'overdeck', subnet: '172.18.0.0/16', project: '', key: '' });
  docker.addStack(STOPPED, 'exited', '172.19.0.0/16');
  docker.containers.push({
    id: 'proxy-id', name: 'overdeck-traefik', state: 'running', project: 'traefik', service: 'traefik',
    networks: new Set(['overdeck', `${STOPPED}_devnet`]),
  });
  mocks.run = (args) => docker.run(args);
  mocks.panes.mockResolvedValue([{ agentId: 'agent-tst-2', state: 'idle' }]);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(mocks.root, { recursive: true, force: true });
});

describe('a rebuild while Docker has no free network (PAN-8174)', () => {
  it('starts the stack on its own subnet and brings no other stack down', async () => {
    const result = await Effect.runPromise(rebuildWorkspaceStack('TST-1'));

    expect(result).toMatchObject({ success: true, composeProjectName: STARTING });
    expect(docker.networks.find((network) => network.name === `${STARTING}_devnet`)?.subnet).toMatch(/\/26$/);
    expect(upCalls()).toHaveLength(1);
    expect(downProjects()).not.toContain(STOPPED);
    expect(networkNames()).toContain(`${STOPPED}_devnet`);
  });

  it.each([0, 1])('releases the stack of an idle agent when no own subnet is possible and down exits %i', async (downExit) => {
    docker.ownSubnets = false;
    docker.downExit = downExit;

    const result = await Effect.runPromise(rebuildWorkspaceStack('TST-1'));

    expect(result).toMatchObject({ success: true });
    expect(upCalls()).toHaveLength(2);
    expect(networkNames()).toEqual(['overdeck', `${STARTING}_devnet`]);
    // The proxy was only taken off the network; it still runs.
    expect(docker.containers.find((container) => container.id === 'proxy-id')?.networks).toEqual(new Set(['overdeck']));
    expect(docker.calls.some((args) => args.includes('-v') || args.includes('--volumes'))).toBe(false);
    expect(readPipelineJournal(workspaceOf(STOPPED))).toMatchObject([{
      type: 'stack.evicted',
      data: { networks: [`${STOPPED}_devnet`], networksRemaining: [], containers: [`${STOPPED}-dev-1`] },
    }]);
  });

  it('creates the released stack again on its own subnet when somebody needs it', async () => {
    docker.ownSubnets = false;
    await Effect.runPromise(rebuildWorkspaceStack('TST-1'));
    docker.ownSubnets = true;

    const restored = await restoreReclaimedStack({ issueId: 'TST-2', workspacePath: workspaceOf(STOPPED), trigger: 'spawn' });

    expect(restored).toMatchObject({ kind: 'restored', started: [`${STOPPED}-dev-1`] });
    expect(docker.networks.find((network) => network.name === `${STOPPED}_devnet`)?.subnet).toMatch(/\/26$/);
    expect(networkNames()).toContain(`${STARTING}_devnet`);
    expect(docker.calls.some((args) => args.includes('--volumes'))).toBe(false);
  });

  it('leaves a running container of another stack connected to the only stopped stack (PAN-8269)', async () => {
    docker.ownSubnets = false;
    docker.containers.push({
      id: 'foreign-id', name: 'open-design-api-1', state: 'running', project: 'open-design', service: 'api',
      networks: new Set([`${STOPPED}_devnet`]),
    });

    const result = await Effect.runPromise(rebuildWorkspaceStack('TST-1'));

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('fully subnetted') });
    expect(downProjects()).not.toContain(STOPPED);
    expect(docker.containers.find((container) => container.id === 'foreign-id')?.networks).toEqual(new Set([`${STOPPED}_devnet`]));
    expect(networkNames()).toContain(`${STOPPED}_devnet`);
  });

  it('keeps the stack of a working agent and reports the refusal', async () => {
    docker.ownSubnets = false;
    mocks.panes.mockResolvedValue([{ agentId: 'agent-tst-2', state: 'working' }]);

    const result = await Effect.runPromise(rebuildWorkspaceStack('TST-1'));

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('fully subnetted') });
    expect(upCalls()).toHaveLength(1);
    expect(networkNames()).toContain(`${STOPPED}_devnet`);
    expect(existsSync(join(workspaceOf(STOPPED), '.overdeck', 'pipeline.jsonl'))).toBe(false);
  });
});
