import { promises as fsp } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn<(args: string[]) => { stdout: string; code?: number }>());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (_file: string, args: string[], _options: unknown, callback: (error: Error | null, result?: unknown) => void) => {
      const { stdout, code } = execFileMock(args);
      if (code === undefined) callback(null, { stdout, stderr: '' });
      else callback(Object.assign(new Error('docker failed'), { code, stdout }));
    },
  };
});

import {
  assessBridgePoolPressure,
  bridgePoolLimitFromPools,
  type BridgePoolRefusal,
  cidrOverlaps,
  DEFAULT_DOCKER_BRIDGE_POOL_LIMIT,
  deleteBridgePoolRefusal,
  dockerPoolRanges,
  formatBridgePoolBreakdown,
  groupBridgeNetworkNames,
  isBridgePoolExhaustedError,
  isEvictionSpentError,
  listBridgeNetworks,
  listPoolNetworkNames,
  parseBridgeNetworks,
  readBridgePoolRefusal,
  readDockerDaemonPools,
  recordBridgePoolRefusal,
  resolveBridgePoolLimit,
  writeBridgePoolRefusal,
} from '../docker-bridge-pool.js';

function inspected(name: string, subnets: string[] | null, labels: Record<string, string> | null = {}): string {
  return JSON.stringify({ Name: name, Labels: labels, IPAM: { Config: subnets?.map((Subnet) => ({ Subnet })) ?? null } });
}

/** Scripts `docker network ls` and `docker network inspect`; `gone` ids are missing at the inspect. */
function scriptDocker(networks: Record<string, string>, gone: string[] = []): void {
  execFileMock.mockImplementation((args) => {
    if (args[1] === 'ls') return { stdout: [...Object.keys(networks), ...gone].join('\n') + '\n' };
    return { stdout: Object.values(networks).join('\n') + '\n', ...(gone.length > 0 ? { code: 1 } : {}) };
  });
}

describe('parseBridgeNetworks', () => {
  it('reads name, compose labels, IPv4 subnets and running containers, and drops blank lines', () => {
    const stdout = [
      inspected('bridge', ['172.17.0.0/16', 'fd00::/64'], null),
      '',
      inspected('a_devnet', null, { 'com.docker.compose.project': 'a', 'com.docker.compose.network': 'devnet' }),
      JSON.stringify({ Name: 'b_devnet', Containers: { 'id-1': { Name: 'b-api-1' }, 'id-2': { Name: 'overdeck-traefik' } } }),
      JSON.stringify({ Name: 'c_devnet', Containers: null }),
      '',
    ].join('\n');
    expect(parseBridgeNetworks(stdout)).toEqual([
      { name: 'bridge', composeProject: '', composeNetwork: '', subnets: ['172.17.0.0/16'], inUseBy: [] },
      { name: 'a_devnet', composeProject: 'a', composeNetwork: 'devnet', subnets: [], inUseBy: [] },
      { name: 'b_devnet', composeProject: '', composeNetwork: '', subnets: [], inUseBy: ['b-api-1', 'overdeck-traefik'] },
      { name: 'c_devnet', composeProject: '', composeNetwork: '', subnets: [], inUseBy: [] },
    ]);
  });

  it('returns an empty list for empty output', () => {
    expect(parseBridgeNetworks('')).toEqual([]);
  });
});

describe('pool membership (PAN-8174)', () => {
  beforeEach(() => { execFileMock.mockReset(); });

  it('compares ranges at the wider prefix', () => {
    expect(cidrOverlaps('10.213.0.64/26', '10.213.0.0/16')).toBe(true);
    expect(cidrOverlaps('10.0.0.0/8', '10.213.0.64/26')).toBe(true);
    expect(cidrOverlaps('10.213.0.64/26', '10.213.0.128/26')).toBe(false);
    expect(cidrOverlaps('192.168.255.0/24', '192.168.0.0/16')).toBe(true);
    expect(cidrOverlaps('0.0.0.0/0', '203.0.113.0/24')).toBe(true);
    expect(cidrOverlaps('fd00::/64', '0.0.0.0/0')).toBe(false);
    expect(cidrOverlaps('10.0.0.256/24', '10.0.0.0/8')).toBe(false);
  });

  it('uses the declared pools, else the built-in ones without 172.16.0.0/16', () => {
    expect(dockerPoolRanges([{ base: '10.200.0.0/16', size: 24 }, { base: 'fd00::/48', size: 64 }])).toEqual(['10.200.0.0/16']);
    for (const pools of [null, [], [{ size: 24 }]]) {
      const ranges = dockerPoolRanges(pools);
      expect(ranges).toHaveLength(16);
      expect(ranges).toContain('172.17.0.0/16');
      expect(ranges).toContain('172.31.0.0/16');
      expect(ranges).toContain('192.168.0.0/16');
      expect(ranges).not.toContain('172.16.0.0/16');
    }
  });

  it('counts a network with its own ipam subnet only when that subnet lies in a pool', async () => {
    scriptDocker({
      id1: inspected('bridge', ['172.17.0.0/16']),
      id2: inspected('own-outside', ['10.99.0.0/24']),
      id3: inspected('own-inside', ['192.168.77.0/24']),
      id4: inspected('no-subnet', null),
    });

    expect(await listPoolNetworkNames(null)).toEqual(['bridge', 'own-inside']);
    expect(await listPoolNetworkNames([{ base: '10.99.0.0/16', size: 24 }])).toEqual(['own-outside']);
    expect(execFileMock).toHaveBeenLastCalledWith(['network', 'inspect', '--format', '{{json .}}', 'id1', 'id2', 'id3', 'id4']);
  });

  it('returns the other networks when one goes between the listing and the inspect', async () => {
    scriptDocker({ id1: inspected('bridge', ['172.17.0.0/16']), id2: inspected('own', ['10.213.0.0/26']) }, ['gone']);

    expect((await listBridgeNetworks()).map((network) => network.name)).toEqual(['bridge', 'own']);
  });

  it('throws when the inspect fails without rows, and skips it when there is no network', async () => {
    execFileMock.mockImplementation((args) => (args[1] === 'ls' ? { stdout: 'id1\n' } : { stdout: '\n', code: 1 }));
    await expect(listBridgeNetworks()).rejects.toThrow('docker failed');

    execFileMock.mockReset();
    execFileMock.mockReturnValue({ stdout: '\n' });
    expect(await listBridgeNetworks()).toEqual([]);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });
});

describe('readDockerDaemonPools without a readable daemon.json (PAN-8174)', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    vi.spyOn(fsp, 'readFile').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('takes the pools that the daemon reports', async () => {
    execFileMock.mockReturnValue({ stdout: '[{"Base":"10.200.0.0/16","Size":24}]\n' });
    expect(await readDockerDaemonPools()).toEqual([{ base: '10.200.0.0/16', size: 24 }]);
    expect(execFileMock).toHaveBeenCalledExactlyOnceWith(['info', '--format', '{{json .DefaultAddressPools}}']);
  });

  it.each([{ stdout: 'null\n' }, { stdout: '', code: 1 }])('has none when the daemon answers %j', async (answer) => {
    execFileMock.mockReturnValue(answer);
    expect(await readDockerDaemonPools()).toBeNull();
  });
});

describe('groupBridgeNetworkNames', () => {
  it('groups workspace stack networks by project prefix, largest first', () => {
    const groups = groupBridgeNetworkNames([
      'bridge',
      'overdeck',
      'myn-feature-min-852_devnet',
      'myn-feature-min-858_devnet',
      'myn-feature-min-864_devnet',
      'overdeck-feature-pan-2997_devnet',
      'overdeck-feature-pan-2998_default',
      'myn-main_devnet',
    ]);

    expect(groups).toEqual([
      { label: 'myn-feature-*', count: 3 },
      { label: 'other', count: 3 },
      { label: 'overdeck-feature-*', count: 2 },
    ]);
  });

  it('counts a _default-suffixed workspace network with its project', () => {
    // The old regex required `_devnet`, so `overdeck-feature-pan-2997_default`
    // was invisible even under the overdeck- prefix (PAN-3053).
    const groups = groupBridgeNetworkNames(['overdeck-feature-pan-2997_default']);
    expect(groups).toEqual([{ label: 'overdeck-feature-*', count: 1 }]);
  });

  it('counts the network of a Rally issue with its project (PAN-6605)', () => {
    expect(groupBridgeNetworkNames(['shop-feature-us100_devnet', 'shop-feature-us100abc_devnet'])).toEqual([
      { label: 'other', count: 1 },
      { label: 'shop-feature-*', count: 1 },
    ]);
  });

  it('returns nothing for no networks', () => {
    expect(groupBridgeNetworkNames([])).toEqual([]);
  });
});

describe('bridgePoolLimitFromPools', () => {
  it('sums the subnets each pool provides', () => {
    expect(bridgePoolLimitFromPools([{ base: '10.200.0.0/16', size: 24 }])).toBe(256);
    expect(bridgePoolLimitFromPools([
      { base: '172.17.0.0/12', size: 16 },
      { base: '192.168.0.0/16', size: 20 },
    ])).toBe(32);
  });

  it('returns null when pools are absent, empty, or malformed', () => {
    expect(bridgePoolLimitFromPools(null)).toBeNull();
    expect(bridgePoolLimitFromPools([])).toBeNull();
    expect(bridgePoolLimitFromPools([{ base: '10.0.0.0/16' }])).toBeNull();
    expect(bridgePoolLimitFromPools([{ base: 'not-a-cidr', size: 24 }])).toBeNull();
    // A size narrower than the base mask would carve fewer than one subnet.
    expect(bridgePoolLimitFromPools([{ base: '10.0.0.0/24', size: 16 }])).toBeNull();
  });
});

describe('assessBridgePoolPressure', () => {
  it('counts every bridge network against the limit', () => {
    // The host measured in PAN-3053: 31 bridge networks, only 12 overdeck-named.
    const names = [
      'bridge',
      'overdeck',
      'acme',
      'myn-main_devnet',
      'overdeck-feature-pan-2997_default',
      ...Array.from({ length: 13 }, (_, i) => `myn-feature-min-${800 + i}_devnet`),
      ...Array.from({ length: 13 }, (_, i) => `overdeck-feature-pan-${1000 + i}_devnet`),
    ];
    expect(names).toHaveLength(31);

    const pressure = assessBridgePoolPressure(names);

    expect(pressure.total).toBe(31);
    expect(pressure.limit).toBe(DEFAULT_DOCKER_BRIDGE_POOL_LIMIT);
    expect(pressure.headroom).toBe(0);
    expect(pressure.underPressure).toBe(true);
    expect(pressure.exhausted).toBe(true);
  });

  it('reports pressure five slots out and healthy one slot before that', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `net-${i}`);

    expect(assessBridgePoolPressure(names(25)).underPressure).toBe(false);
    expect(assessBridgePoolPressure(names(26)).underPressure).toBe(true);
    expect(assessBridgePoolPressure(names(26)).exhausted).toBe(false);
    expect(assessBridgePoolPressure(names(26)).headroom).toBe(5);
  });

  it('honours a wider configured limit', () => {
    const names = Array.from({ length: 40 }, (_, i) => `net-${i}`);
    const pressure = assessBridgePoolPressure(names, 256);

    expect(pressure.limit).toBe(256);
    expect(pressure.headroom).toBe(216);
    expect(pressure.underPressure).toBe(false);
  });

  it('never reports negative headroom past the limit', () => {
    const names = Array.from({ length: 40 }, (_, i) => `net-${i}`);
    expect(assessBridgePoolPressure(names, 31).headroom).toBe(0);
  });
});

describe('formatBridgePoolBreakdown', () => {
  it('renders a comma-separated per-project tally', () => {
    expect(formatBridgePoolBreakdown([
      { label: 'myn-feature-*', count: 13 },
      { label: 'overdeck-feature-*', count: 6 },
      { label: 'other', count: 5 },
    ])).toBe('myn-feature-* 13, overdeck-feature-* 6, other 5');
  });

  it('renders empty for no groups', () => {
    expect(formatBridgePoolBreakdown([])).toBe('');
  });
});

describe('PAN-6752 pool refusal, refusal record and learned limit', () => {
  const POOL_REFUSAL_TEXT = [
    'Command failed: docker compose -f .devcontainer/docker-compose.devcontainer.yml -p myn-feature-min-1209 up -d --build',
    ' Network myn-feature-min-1209_devnet  Creating',
    ' Network myn-feature-min-1209_devnet  Error',
    'failed to create network myn-feature-min-1209_devnet: Error response from daemon: all predefined address pools have been fully subnetted',
  ].join('\n');

  it('recognises the daemon pool refusal and only that', () => {
    expect(isBridgePoolExhaustedError(POOL_REFUSAL_TEXT)).toBe(true);
    expect(isBridgePoolExhaustedError('failed to solve: process "/bin/sh -c bun install" did not complete successfully: exit code: 1')).toBe(false);
    expect(isBridgePoolExhaustedError(null)).toBe(false);
  });

  it('recognises an error after which a stack was already brought down', () => {
    expect(isEvictionSpentError(`${POOL_REFUSAL_TEXT}\nBrought down the stopped stack of MIN-1209, but Docker still refused the network.`)).toBe(true);
    expect(isEvictionSpentError(POOL_REFUSAL_TEXT)).toBe(false);
    expect(isEvictionSpentError(undefined)).toBe(false);
  });

  describe('resolveBridgePoolLimit', () => {
    const nowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const hoursAgo = (hours: number) => new Date(nowMs - hours * 60 * 60 * 1000).toISOString();

    it('uses the refusal count while the record is valid', () => {
      const refusal: BridgePoolRefusal = { at: hoursAgo(1), total: 30, poolLimit: 31 };
      expect(resolveBridgePoolLimit({ poolLimit: 31, refusal, observedTotal: 30, nowMs })).toEqual({ limit: 30, refusal });
    });

    it('falls back to the pool limit with no record', () => {
      expect(resolveBridgePoolLimit({ poolLimit: 31, refusal: null, observedTotal: 30, nowMs })).toEqual({ limit: 31 });
    });

    it('ignores a record older than 7 days', () => {
      const refusal: BridgePoolRefusal = { at: hoursAgo(8 * 24), total: 30, poolLimit: 31 };
      expect(resolveBridgePoolLimit({ poolLimit: 31, refusal, observedTotal: 30, nowMs })).toEqual({ limit: 31 });
    });

    it('ignores a record taken under a different pool configuration', () => {
      const refusal: BridgePoolRefusal = { at: hoursAgo(1), total: 30, poolLimit: 256 };
      expect(resolveBridgePoolLimit({ poolLimit: 31, refusal, observedTotal: 30, nowMs })).toEqual({ limit: 31 });
    });

    it('marks the record disproven when more networks are observed than it recorded', () => {
      const refusal: BridgePoolRefusal = { at: hoursAgo(1), total: 30, poolLimit: 31 };
      expect(resolveBridgePoolLimit({ poolLimit: 31, refusal, observedTotal: 31, nowMs })).toEqual({ limit: 31, disproven: true });
    });
  });

  describe('refusal record file', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'pan-6752-refusal-'));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('reads null for a missing file and for malformed JSON', async () => {
      const path = join(dir, 'cache', 'docker-bridge-pool-refusal.json');
      expect(await readBridgePoolRefusal(path)).toBeNull();

      const malformed = join(dir, 'malformed.json');
      await writeFile(malformed, '{"at":"x"}');
      expect(await readBridgePoolRefusal(malformed)).toBeNull();

      const notJson = join(dir, 'not-json.json');
      await writeFile(notJson, 'not json');
      expect(await readBridgePoolRefusal(notJson)).toBeNull();
    });

    it('round-trips a written record and creates the cache directory', async () => {
      const path = join(dir, 'cache', 'docker-bridge-pool-refusal.json');
      const refusal: BridgePoolRefusal = { at: '2026-12-19T01:00:00.000Z', total: 30, poolLimit: 31 };
      await writeBridgePoolRefusal(refusal, path);
      expect(await readBridgePoolRefusal(path)).toEqual(refusal);
      expect(JSON.parse(await readFile(path, 'utf-8'))).toEqual(refusal);
    });

    it('deletes the record and does not throw when it is already gone', async () => {
      const path = join(dir, 'cache', 'docker-bridge-pool-refusal.json');
      await writeBridgePoolRefusal({ at: '2026-12-19T01:00:00.000Z', total: 30, poolLimit: 31 }, path);
      await deleteBridgePoolRefusal(path);
      expect(await readBridgePoolRefusal(path)).toBeNull();
      await expect(deleteBridgePoolRefusal(path)).resolves.toBeUndefined();
    });
  });

  describe('recordBridgePoolRefusal', () => {
    const names = Array.from({ length: 30 }, (_, i) => `net-${i}`);
    const now = () => Date.parse('2026-12-19T01:00:00.000Z');

    it('records the bridge count and the pool-derived limit', async () => {
      const write = vi.fn(async (_refusal: BridgePoolRefusal) => undefined);
      const result = await recordBridgePoolRefusal({
        listPoolNetworkNames: async () => names,
        readPools: async () => null,
        write,
        now,
      });
      const expected = { at: '2026-12-19T01:00:00.000Z', total: 30, poolLimit: DEFAULT_DOCKER_BRIDGE_POOL_LIMIT };
      expect(result).toEqual(expected);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(expected);
    });

    it('counts only the networks that use the pool', async () => {
      scriptDocker({
        id1: inspected('bridge', ['172.17.0.0/16']),
        id2: inspected('own', ['10.213.0.0/26']),
      });
      const write = vi.fn(async (_refusal: BridgePoolRefusal) => undefined);
      const result = await recordBridgePoolRefusal({ readPools: async () => null, write, now });
      expect(result?.total).toBe(1);
    });

    it('returns null and writes nothing when the network listing fails', async () => {
      const write = vi.fn(async (_refusal: BridgePoolRefusal) => undefined);
      const result = await recordBridgePoolRefusal({
        listPoolNetworkNames: async () => {
          throw new Error('docker: command not found');
        },
        readPools: async () => null,
        write,
        now,
      });
      expect(result).toBeNull();
      expect(write).not.toHaveBeenCalled();
    });

    it('returns null when the write fails', async () => {
      const result = await recordBridgePoolRefusal({
        listPoolNetworkNames: async () => names,
        readPools: async () => null,
        write: async () => {
          throw new Error('EACCES');
        },
        now,
      });
      expect(result).toBeNull();
    });
  });
});
