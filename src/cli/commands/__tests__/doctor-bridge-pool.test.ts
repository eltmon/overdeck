import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock child_process so `which docker` and `docker network ls` are scripted per test.
const execSyncMock = vi.fn<(cmd: string, opts?: unknown) => string>();
const listMock = vi.fn<(cmd: string) => void>();
const execMock = vi.fn<(cmd: string, opts?: unknown) => Promise<{ stdout: string; stderr: string }>>();

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execSync: (cmd: string, opts?: unknown) => execSyncMock(cmd, opts),
    execFile: (file: string, args: string[], opts: unknown, callback: (error: Error | null, result?: unknown) => void) => {
      // `docker network ls -q` answers ids; the scripted stdout is the inspect output.
      if (args[1] === 'ls') {
        listMock(`${file} ${args.join(' ')}`);
        callback(null, { stdout: 'id1\n', stderr: '' });
        return;
      }
      execMock(`${file} ${args.join(' ')}`, opts).then((result) => callback(null, result), (err) => callback(err));
    },
  };
});

// Mock fs.promises.readFile for /etc/docker/daemon.json and the PAN-6752
// refusal record; any other path rejects with ENOENT.
const readFileMock = vi.fn<(path: string, encoding: string) => Promise<string>>();
let refusalJson: string | null = null;
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: (path: string, encoding: string) => {
        if (path === '/etc/docker/daemon.json') return readFileMock(path, encoding);
        if (path.endsWith('docker-bridge-pool-refusal.json') && refusalJson !== null) {
          return Promise.resolve(refusalJson);
        }
        return Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }));
      },
    },
  };
});

import { checkDockerBridgeNetworkPool } from '../doctor.js';

/** `docker network inspect` output with every network inside the given range. */
function poolNetworks(names: string[], subnet = '172.18.0.0/16'): string {
  return names.map((Name) => JSON.stringify({ Name, Labels: {}, IPAM: { Config: [{ Subnet: subnet }] } })).join('\n');
}

/** 10.200.0.0/16 carved at size 24 → 2^(24-16) = 256 slots. */
const WIDE_POOLS = JSON.stringify({ 'default-address-pools': [{ base: '10.200.0.0/16', size: 24 }] });

describe('doctor checkDockerBridgeNetworkPool (PAN-2510, PAN-3053)', () => {
  beforeEach(() => {
    execSyncMock.mockReset();
    execMock.mockReset();
    listMock.mockReset();
    readFileMock.mockReset();
    refusalJson = null;

    // Docker is on PATH by default.
    execSyncMock.mockImplementation((cmd: string) => {
      if (cmd.startsWith('which docker')) return '/usr/bin/docker\n';
      throw new Error(`unexpected execSync: ${cmd}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns an empty array when docker is not installed', async () => {
    execSyncMock.mockImplementation((cmd: string) => {
      if (cmd.startsWith('which docker')) throw new Error('not found');
      throw new Error(`unexpected execSync: ${cmd}`);
    });

    const results = await checkDockerBridgeNetworkPool();

    expect(results).toEqual([]);
    expect(execMock).not.toHaveBeenCalled();
  });

  it('asks docker for every bridge network rather than filtering by name', async () => {
    execMock.mockResolvedValue({ stdout: poolNetworks(['bridge']), stderr: '' });
    readFileMock.mockResolvedValue(WIDE_POOLS);

    await checkDockerBridgeNetworkPool();

    expect(listMock).toHaveBeenCalledWith(expect.stringContaining('--filter driver=bridge'));
  });

  it('warns on the host-wide bridge count, not the overdeck-named subset', async () => {
    // PAN-3053 regression: only 12 of these carry the `overdeck-feature-*_devnet`
    // name the old check filtered on, so it reported 12 against a threshold of
    // 26 — healthy — while the host sat 5 slots from total exhaustion.
    const networks = [
      'bridge',
      'overdeck',
      'acme',
      'myn-main_devnet',
      ...Array.from({ length: 10 }, (_, i) => `myn-feature-min-${800 + i}_devnet`),
      ...Array.from({ length: 12 }, (_, i) => `overdeck-feature-pan-${1000 + i}_devnet`),
    ];
    expect(networks).toHaveLength(26);

    execMock.mockResolvedValue({ stdout: poolNetworks(networks), stderr: '' });
    readFileMock.mockRejectedValue(new Error('ENOENT')); // no daemon.json → default ~31 limit

    const results = await checkDockerBridgeNetworkPool();

    const warning = results.find((r) => r.name === 'Docker bridge network pool');
    expect(warning?.status).toBe('warn');
    expect(warning?.message).toContain('26 of ~31');
    expect(warning?.message).toContain('5 left');
    // The per-prefix breakdown survives as diagnostic detail.
    expect(warning?.message).toContain('overdeck-feature-* 12');
    expect(warning?.message).toContain('myn-feature-* 10');
    expect(warning?.message).toContain('other 4');
  });

  it('reports an error once the pool is fully consumed', async () => {
    const networks = Array.from({ length: 31 }, (_, i) => `myn-feature-min-${800 + i}_devnet`);
    execMock.mockResolvedValue({ stdout: poolNetworks(networks), stderr: '' });
    readFileMock.mockRejectedValue(new Error('ENOENT'));

    const results = await checkDockerBridgeNetworkPool();

    const check = results.find((r) => r.name === 'Docker bridge network pool');
    expect(check?.status).toBe('error');
    expect(check?.message).toContain('31 bridge networks');
    expect(check?.message).toContain('cannot be created');
    expect(check?.fix).toContain('New workspaces use their own address range');
    expect(check?.fix).not.toMatch(/daemon\.json|default-address-pools/);
  });

  it('derives the limit from default-address-pools instead of false-alarming at 26', async () => {
    const networks = Array.from({ length: 40 }, (_, i) => `overdeck-feature-pan-${1000 + i}_devnet`);
    execMock.mockResolvedValue({ stdout: poolNetworks(networks, '10.200.7.0/24'), stderr: '' });
    readFileMock.mockResolvedValue(WIDE_POOLS);

    const results = await checkDockerBridgeNetworkPool();

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('ok');
    expect(results[0].message).toContain('40 of ~256');
  });

  it('says nothing about default-address-pools when daemon.json lacks them (PAN-8174)', async () => {
    execMock.mockResolvedValue({ stdout: poolNetworks(['overdeck-feature-pan-1234_devnet']), stderr: '' });
    readFileMock.mockResolvedValue(JSON.stringify({}));

    const results = await checkDockerBridgeNetworkPool();

    expect(results.map((r) => [r.name, r.status])).toEqual([['Docker bridge network pool', 'ok']]);
    expect(JSON.stringify(results)).not.toMatch(/daemon\.json|default-address-pools/);
  });

  it('counts only the networks inside the pools (PAN-8174)', async () => {
    const own = Array.from({ length: 30 }, (_, i) => poolNetworks([`own-${i}`], `10.213.${i}.0/26`));
    execMock.mockResolvedValue({ stdout: [...own, poolNetworks(['bridge', 'a_devnet', 'b_devnet'])].join('\n'), stderr: '' });
    readFileMock.mockRejectedValue(new Error('ENOENT'));

    const results = await checkDockerBridgeNetworkPool();

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('ok');
    expect(results[0].message).toContain('3 of ~31');
  });

  it('returns ok when few networks exist and default-address-pools is configured', async () => {
    execMock.mockResolvedValue({ stdout: poolNetworks(['overdeck-feature-pan-1234_devnet'], '10.200.7.0/24'), stderr: '' });
    readFileMock.mockResolvedValue(WIDE_POOLS);

    const results = await checkDockerBridgeNetworkPool();

    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('Docker bridge network pool');
    expect(results[0].status).toBe('ok');
    expect(results[0].message).toContain('1 of ~256');
  });

  it('stays ok on the built-in pools when daemon.json is missing', async () => {
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
    readFileMock.mockRejectedValue(new Error('ENOENT'));

    const results = await checkDockerBridgeNetworkPool();

    expect(results.map((r) => [r.name, r.status])).toEqual([['Docker bridge network pool', 'ok']]);
    expect(JSON.stringify(results)).not.toMatch(/daemon\.json|default-address-pools/);
  });

  it('does not use execSync for docker network or daemon.json reads', async () => {
    execMock.mockResolvedValue({ stdout: '', stderr: '' });
    readFileMock.mockResolvedValue(JSON.stringify({ 'default-address-pools': [] }));

    await checkDockerBridgeNetworkPool();

    const syncDockerCalls = execSyncMock.mock.calls.filter((call) =>
      String(call[0]).includes('docker network') || String(call[0]).includes('daemon.json'),
    );
    expect(syncDockerCalls).toEqual([]);
  });

  describe('learned limit from a recorded refusal (PAN-6752)', () => {
    const networks = Array.from({ length: 30 }, (_, i) => `myn-feature-min-${800 + i}_devnet`);

    it('reports an error at the bridge count Docker refused at', async () => {
      execMock.mockResolvedValue({ stdout: poolNetworks(networks), stderr: '' });
      readFileMock.mockRejectedValue(new Error('ENOENT')); // default ~31 limit
      refusalJson = JSON.stringify({ at: new Date(Date.now() - 60 * 60 * 1000).toISOString(), total: 30, poolLimit: 31 });

      const results = await checkDockerBridgeNetworkPool();

      const check = results.find((r) => r.name === 'Docker bridge network pool');
      expect(check?.status).toBe('error');
      expect(check?.message).toContain('30-network pool');
      expect(check?.message).toContain('Docker refused a new network at 30 bridges');
    });

    it('still warns against the default limit with no refusal record', async () => {
      execMock.mockResolvedValue({ stdout: poolNetworks(networks), stderr: '' });
      readFileMock.mockRejectedValue(new Error('ENOENT'));

      const results = await checkDockerBridgeNetworkPool();

      const check = results.find((r) => r.name === 'Docker bridge network pool');
      expect(check?.status).toBe('warn');
      expect(check?.message).toContain('30 of ~31');
      expect(check?.message).not.toContain('Docker refused');
    });
  });
});
