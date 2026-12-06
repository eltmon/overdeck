/** PAN-5697: the managed Traefik identity read from Docker, its cache and its refresh rules. */
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  _setManagedTraefikIdentityForTests,
  dashboardRunsInContainer,
  dockerSocketPath,
  ensureManagedTraefikIdentity,
  fetchManagedTraefikIdentity,
  IDENTITY_MAX_AGE_MS,
  IDENTITY_TTL_MS,
  managedTraefikIdentity,
  MISS_REFRESH_INTERVAL_MS,
  type ManagedTraefikIdentity,
  parseManagedTraefikInspect,
} from '../managed-traefik-identity.js';

const INSPECT = {
  State: { Running: true },
  NetworkSettings: {
    Networks: {
      overdeck: { IPAddress: '192.168.48.2', Gateway: '192.168.48.1', GlobalIPv6Address: '', IPv6Gateway: '' },
      'myn-feature-min-1072_devnet': { IPAddress: '172.23.0.2', Gateway: '172.23.0.1' },
    },
  },
};

const identity = (...addresses: string[]): ManagedTraefikIdentity => ({ addresses: new Set(addresses), gateways: new Set(['172.23.0.1']) });

afterEach(() => {
  _setManagedTraefikIdentityForTests(undefined);
});

describe('parseManagedTraefikInspect', () => {
  it('collects every network address and gateway', () => {
    const parsed = parseManagedTraefikInspect(INSPECT);
    expect([...(parsed?.addresses ?? [])].sort()).toEqual(['172.23.0.2', '192.168.48.2']);
    expect([...(parsed?.gateways ?? [])].sort()).toEqual(['172.23.0.1', '192.168.48.1']);
  });

  it('returns null for a stopped container, no networks or junk', () => {
    expect(parseManagedTraefikInspect({ ...INSPECT, State: { Running: false } })).toBeNull();
    expect(parseManagedTraefikInspect({ State: { Running: true }, NetworkSettings: { Networks: {} } })).toBeNull();
    expect(parseManagedTraefikInspect(null)).toBeNull();
    expect(parseManagedTraefikInspect('nope')).toBeNull();
  });
});

describe('dockerSocketPath', () => {
  it('defaults to /var/run/docker.sock and follows a unix DOCKER_HOST', () => {
    expect(dockerSocketPath({})).toBe('/var/run/docker.sock');
    expect(dockerSocketPath({ DOCKER_HOST: 'unix:///run/user/1000/docker.sock' })).toBe('/run/user/1000/docker.sock');
  });

  it('gives up on a non-unix DOCKER_HOST', () => {
    expect(dockerSocketPath({ DOCKER_HOST: 'tcp://10.0.0.5:2375' })).toBeNull();
  });
});

describe('fetchManagedTraefikIdentity over a unix socket', () => {
  it('reads GET /containers/overdeck-traefik/json and fails closed on a 404 or a missing socket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pan-5697-docker-'));
    const socketPath = join(dir, 'docker.sock');
    let status = 200;
    const paths: string[] = [];
    const server = http.createServer((request, response) => {
      paths.push(request.url ?? '');
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status === 200 ? INSPECT : { message: 'No such container' }));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const found = await fetchManagedTraefikIdentity(socketPath);
      expect(found?.addresses.has('172.23.0.2')).toBe(true);
      expect(paths).toEqual(['/containers/overdeck-traefik/json']);
      status = 404;
      expect(await fetchManagedTraefikIdentity(socketPath)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
    expect(await fetchManagedTraefikIdentity(join(dir, 'gone.sock'))).toBeNull();
    expect(await fetchManagedTraefikIdentity(null)).toBeNull();
  });
});

describe('ensureManagedTraefikIdentity cache', () => {
  it('never asks Docker about a loopback or missing peer', async () => {
    const fetch = vi.fn(() => Promise.resolve(identity('172.23.0.2')));
    _setManagedTraefikIdentityForTests(undefined, { fetch });
    await ensureManagedTraefikIdentity('127.0.0.1');
    await ensureManagedTraefikIdentity('::ffff:127.0.0.1');
    await ensureManagedTraefikIdentity('::1');
    await ensureManagedTraefikIdentity(undefined);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fills a cold cache, then answers a known peer from it', async () => {
    const fetch = vi.fn(() => Promise.resolve(identity('172.23.0.2')));
    _setManagedTraefikIdentityForTests(undefined, { fetch });
    await ensureManagedTraefikIdentity('::ffff:172.23.0.2');
    expect(managedTraefikIdentity()?.addresses.has('172.23.0.2')).toBe(true);
    await ensureManagedTraefikIdentity('172.23.0.2');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('shares one Docker read between concurrent requests', async () => {
    const fetch = vi.fn(() => Promise.resolve(identity('172.23.0.2')));
    _setManagedTraefikIdentityForTests(undefined, { fetch });
    await Promise.all([ensureManagedTraefikIdentity('172.23.0.2'), ensureManagedTraefikIdentity('172.23.0.9')]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('re-reads for an unknown peer (Traefik moved), at most once per interval', async () => {
    let t = 1_000_000;
    const fetch = vi.fn(() => Promise.resolve(identity('172.23.0.2')));
    _setManagedTraefikIdentityForTests(identity('172.23.0.2'), { fetch, now: () => t });
    await ensureManagedTraefikIdentity('172.23.0.9');
    await ensureManagedTraefikIdentity('172.23.0.9');
    expect(fetch).toHaveBeenCalledTimes(1);
    t += MISS_REFRESH_INTERVAL_MS;
    await ensureManagedTraefikIdentity('172.23.0.9');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('re-reads a known peer once the TTL passes, so a freed Traefik IP stops being trusted', async () => {
    let t = 1_000_000;
    const fetch = vi.fn(() => Promise.resolve(identity('172.28.0.2')));
    _setManagedTraefikIdentityForTests(identity('172.23.0.2'), { fetch, now: () => t });
    t += IDENTITY_TTL_MS + 1;
    await ensureManagedTraefikIdentity('172.23.0.2');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(managedTraefikIdentity()?.addresses.has('172.23.0.2')).toBe(false);
  });

  it('stops trusting a cache that nobody refreshed past the maximum age', () => {
    let t = 1_000_000;
    _setManagedTraefikIdentityForTests(identity('172.23.0.2'), { now: () => t });
    expect(managedTraefikIdentity()).not.toBeNull();
    t += IDENTITY_MAX_AGE_MS + 1;
    expect(managedTraefikIdentity()).toBeNull();
  });

  it('fails closed and never rejects when Docker is unreadable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    _setManagedTraefikIdentityForTests(undefined, { fetch: () => Promise.reject(new Error('EACCES')) });
    await expect(ensureManagedTraefikIdentity('172.23.0.2')).resolves.toBeUndefined();
    expect(managedTraefikIdentity()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('a dashboard running inside a container', () => {
  it('never asks Docker, and reports that it runs in a container', async () => {
    const fetch = vi.fn(() => Promise.resolve(identity('172.23.0.2')));
    _setManagedTraefikIdentityForTests(undefined, { fetch, inContainer: true });
    await ensureManagedTraefikIdentity('192.168.48.2');
    expect(fetch).not.toHaveBeenCalled();
    expect(dashboardRunsInContainer()).toBe(true);
    _setManagedTraefikIdentityForTests(undefined);
    expect(dashboardRunsInContainer()).toBe(false);
  });
});
