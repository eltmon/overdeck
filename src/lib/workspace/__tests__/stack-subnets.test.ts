import type { NetworkInterfaceInfo } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cidrOverlaps, dockerPoolRanges } from '../../docker-bridge-pool.js';
import { hostRoutes, parseRouteTable, pickSubnets, prepareStackNetworks, type PrepareStackNetworksDeps } from '../stack-subnets.js';

const OVERLAP = 'Error response from daemon: invalid pool request: Pool overlaps with other one on this address space';
const COMPOSE_FILE = '/ws/.devcontainer/docker-compose.devcontainer.yml';
const PROJECT = 'tst-feature-tst-1';
const DEVNET = `${PROJECT}_devnet`;

const first = (taken: string[], seed = 'seed') => pickSubnets({ taken, seed }).next().value as string | undefined;

function interfaces(...cidrs: string[]): () => NodeJS.Dict<NetworkInterfaceInfo[]> {
  return () => ({ eth0: cidrs.map((cidr) => ({ family: cidr.includes(':') ? 'IPv6' : 'IPv4', cidr }) as NetworkInterfaceInfo) });
}

/** One `/proc/net/route` line; destination and mask in the file's little-endian hex. */
const routeLine = (destination: string, mask: string) => `tun0\t${destination}\t00000000\t0001\t0\t0\t0\t${mask}\t0\t0\t0`;
const ROUTE_HEADER = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT';

describe('pickSubnets', () => {
  it('starts in 10.213.0.0/16 with a /26, at a place that the seed decides', () => {
    const subnet = first([])!;
    expect(subnet).toMatch(/^10\.213\.\d+\.\d+\/26$/);
    expect(Number(subnet.split(/[./]/)[3]) % 64).toBe(0);
    expect(first([])).toBe(subnet);
    expect(new Set(Array.from({ length: 20 }, (_, i) => first([], `seed-${i}`))).size).toBeGreaterThan(10);
  });

  it('skips every subnet that overlaps a taken range', () => {
    const subnet = first([])!;
    const third = first([subnet, first([subnet])!])!;
    expect(cidrOverlaps(third, subnet)).toBe(false);
    // A wider range and a single address both rule their subnets out.
    expect(first(['10.213.0.0/17'])).toMatch(/^10\.213\.(12[89]|1[3-9]\d|2\d\d)\./);
    expect(first([subnet.replace('/26', '/32')])).not.toBe(subnet);
  });

  it('goes on to the next ranges when 10.213.0.0/16, then 10.0.0.0/8, is taken', () => {
    expect(first(['10.213.0.0/16'])).toMatch(/^10\.87\./);
    expect(first(['10.0.0.0/8'])).toMatch(/^172\.16\./);
    expect(first(['10.0.0.0/8', '172.16.0.0/12'])).toBeUndefined();
  });

  it('skips a Docker pool that lies in our range', () => {
    expect(first(dockerPoolRanges([{ base: '10.213.0.0/16', size: 24 }]))).toMatch(/^10\.87\./);
  });

  it('offers each of the 3072 subnets once', () => {
    const all = [...pickSubnets({ taken: [], seed: 'seed' })];
    expect(all).toHaveLength(3 * 1024);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('hostRoutes', () => {
  it('reads the little-endian route table', () => {
    expect(parseRouteTable([ROUTE_HEADER, routeLine('0004A8C0', '00FCFFFF'), routeLine('0000D50A', '0000FFFF'), ''].join('\n')))
      .toEqual(['192.168.4.0/22', '10.213.0.0/16']);
  });

  it('ignores the default route and both halves of a full-tunnel VPN, but keeps a pushed 10.0.0.0/8', async () => {
    const table = [
      ROUTE_HEADER,
      routeLine('00000000', '00000000'),
      routeLine('00000000', '00000080'),
      routeLine('00000080', '00000080'),
      routeLine('0000000A', '000000FF'),
    ].join('\n');
    const routes = await hostRoutes({ interfaces: interfaces('192.168.4.41/22', 'fe80::1/64'), readRouteTable: async () => table });
    expect(routes).toEqual(['192.168.4.41/22', '10.0.0.0/8']);
    expect(first(routes)).toMatch(/^172\.16\./);
  });

  it('uses the interfaces alone where there is no route table file', async () => {
    expect(await hostRoutes({ interfaces: interfaces('10.213.7.9/16'), readRouteTable: async () => null })).toEqual(['10.213.7.9/16']);
  });
});

describe('prepareStackNetworks', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  /** `create` answers one entry per `docker network create`: an error text, or null for success. */
  function fakeDocker(networks: Record<string, unknown>, create: (attempt: number) => string | null = () => null, name = PROJECT) {
    const calls: Array<{ args: string[]; cwd?: string }> = [];
    let attempts = 0;
    const docker = vi.fn<PrepareStackNetworksDeps['docker']>(async (args, options) => {
      calls.push({ args, cwd: options.cwd });
      if (args[0] === 'compose') return JSON.stringify({ name, networks });
      const failure = create(attempts);
      attempts += 1;
      if (failure !== null) throw new Error(failure);
      return 'id\n';
    });
    const deps: PrepareStackNetworksDeps = { docker, listNetworks: async () => [], readPools: async () => null, hostRoutes: async () => [] };
    const creates = () => calls.filter((call) => call.args[0] === 'network').map((call) => call.args);
    return { deps, calls, creates };
  }

  const subnetOf = (args: string[]) => args[args.indexOf('--subnet') + 1];

  it('creates a plain network with a /26 from 10.213.0.0/16 and the two Compose labels', async () => {
    const { deps, calls, creates } = fakeDocker({ devnet: { name: DEVNET, ipam: {} } });

    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE, projectName: PROJECT }, deps)).toEqual({ created: [DEVNET] });

    expect(calls[0]).toEqual({ args: ['compose', '-f', COMPOSE_FILE, '-p', PROJECT, 'config', '--format', 'json'], cwd: '/ws/.devcontainer' });
    expect(creates()).toEqual([[
      'network', 'create', '--driver', 'bridge', '--subnet', expect.stringMatching(/^10\.213\.\d+\.\d+\/26$/),
      '--label', `com.docker.compose.project=${PROJECT}`, '--label', 'com.docker.compose.network=devnet', DEVNET,
    ]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('passes no -p without a project name and takes the project from the file', async () => {
    const { deps, calls, creates } = fakeDocker({ default: { name: 'other_default', ipam: {}, driver: 'bridge' } }, undefined, 'other');
    expect((await prepareStackNetworks({ composeFile: COMPOSE_FILE }, deps)).created).toEqual(['other_default']);
    expect(calls[0].args).not.toContain('-p');
    expect(creates()[0]).toContain('com.docker.compose.project=other');
  });

  it('leaves an existing, an external and a customised network alone', async () => {
    const { deps, creates } = fakeDocker({
      devnet: { name: DEVNET, ipam: {} },
      overdeck: { name: 'overdeck', ipam: {}, external: true },
      own: { name: `${PROJECT}_own`, ipam: { config: [{ subnet: '10.99.0.0/24' }] } },
      mtu: { name: `${PROJECT}_mtu`, ipam: {}, driver_opts: { 'com.docker.network.driver.mtu': '1400' } },
      vlan: { name: `${PROJECT}_vlan`, ipam: {}, driver: 'macvlan' },
    });
    deps.listNetworks = async () => [{ name: DEVNET, composeProject: PROJECT, composeNetwork: 'devnet', subnets: ['172.20.0.0/16'] }];

    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, deps)).toEqual({ created: [] });
    expect(creates()).toEqual([]);
  });

  it('avoids host routes, Docker networks and its own earlier subnets', async () => {
    const { deps, creates } = fakeDocker({ a: { name: 'a', ipam: {} }, b: { name: 'b', ipam: {} } });
    deps.hostRoutes = async () => ['10.213.0.0/17'];
    // Only the last two /26 of the range are free.
    deps.listNetworks = async () => [{
      name: 'x', composeProject: '', composeNetwork: '',
      subnets: ['10.213.128.0/18', '10.213.192.0/19', '10.213.224.0/20', '10.213.240.0/21', '10.213.248.0/22', '10.213.252.0/23', '10.213.254.0/24', '10.213.255.0/25'],
    }];

    await prepareStackNetworks({ composeFile: COMPOSE_FILE }, deps);
    expect(creates().map(subnetOf).sort()).toEqual(['10.213.255.128/26', '10.213.255.192/26']);
  });

  it('takes the next subnet when Docker answers that the pool overlaps', async () => {
    const { deps, creates } = fakeDocker({ devnet: { name: DEVNET, ipam: {} } }, (attempt) => (attempt < 2 ? OVERLAP : null));
    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, deps)).toEqual({ created: [DEVNET] });
    expect(new Set(creates().map(subnetOf)).size).toBe(3);
  });

  it('gives up after 20 refusals without an error', async () => {
    const { deps, creates } = fakeDocker({ devnet: { name: DEVNET, ipam: {} } }, () => OVERLAP);
    const result = await prepareStackNetworks({ composeFile: COMPOSE_FILE }, deps);
    expect(result).toEqual({ created: [], skipped: expect.stringContaining('refused 20 subnets') });
    expect(creates()).toHaveLength(20);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('goes on when somebody else created the network in the meantime', async () => {
    const { deps } = fakeDocker(
      { a: { name: 'a', ipam: {} }, b: { name: 'b', ipam: {} } },
      (attempt) => (attempt === 0 ? 'Error response from daemon: network with name a already exists' : null),
    );
    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, deps)).toEqual({ created: ['b'] });
  });

  it('resolves with skipped when a step fails', async () => {
    const config = fakeDocker({});
    config.deps.docker = async () => { throw new Error('unknown flag: --format'); };
    const listing = fakeDocker({ devnet: { name: DEVNET, ipam: {} } });
    listing.deps.listNetworks = async () => { throw new Error('daemon gone'); };
    const create = fakeDocker({ devnet: { name: DEVNET, ipam: {} } }, () => 'permission denied');

    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, config.deps)).toEqual({ created: [], skipped: 'unknown flag: --format' });
    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, listing.deps)).toEqual({ created: [], skipped: 'daemon gone' });
    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, create.deps)).toEqual({ created: [], skipped: 'permission denied' });
    expect(create.creates()).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('creates nothing for a project or network name that could be read as an argument', async () => {
    const badProject = fakeDocker({ devnet: { name: DEVNET, ipam: {} } }, undefined, '--privileged');
    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, badProject.deps)).toMatchObject({ created: [], skipped: expect.any(String) });
    expect(badProject.creates()).toEqual([]);

    const badNetwork = fakeDocker({ devnet: { name: '--ingress', ipam: {} } });
    expect(await prepareStackNetworks({ composeFile: COMPOSE_FILE }, badNetwork.deps)).toEqual({ created: [] });
    expect(badNetwork.creates()).toEqual([]);
  });
});
