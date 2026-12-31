/**
 * PAN-8174: a subnet of its own for every workspace stack.
 *
 * Docker's default address pools hold about 31 bridge networks for the whole
 * host, and every stack that Compose creates takes one. A network with an
 * explicit subnet outside the pools takes none, so Overdeck creates the
 * stack's plain networks itself, right before `docker compose up`, with the two
 * labels that make Compose use them as its own.
 *
 * - A network that is external, that has options of its own, or that exists
 *   already is left alone.
 * - The ranges are RFC 1918 because the dashboard trusts its proxy only from
 *   such an address (`isRfc1918` in `dashboard-auth.ts`).
 * - Preparation never fails a start: when it cannot create a network, Compose
 *   creates it from Docker's pool as before.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

import {
  type BridgeNetwork,
  cidrOverlaps,
  dockerPoolRanges,
  listBridgeNetworks,
  readDockerDaemonPools,
} from '../docker-bridge-pool.js';
import { resolveHostTool } from '../host-tools.js';
import { COMPOSE_PROJECT_RE, CONTAINER_NAME_RE } from './stack-reclaim-docker.js';

const execFileAsync = promisify(execFile);

/** The first two octets of each /16 that stacks take their subnets from, in order. */
const STACK_RANGES = ['10.213', '10.87', '172.16'] as const;
/** 61 usable addresses; one /16 holds 1024 of these subnets. */
const SUBNET_PREFIX = 26;
const SUBNET_SIZE = 2 ** (32 - SUBNET_PREFIX);
const SUBNETS_PER_RANGE = 2 ** (SUBNET_PREFIX - 16);

const MAX_CREATE_ATTEMPTS = 20;
const DOCKER_TIMEOUT_MS = 30_000;
const ROUTE_TABLE_PATH = '/proc/net/route';

/** Free /26 subnets in order of preference. Each range starts at a place that `seed` decides. */
export function* pickSubnets(input: { taken: readonly string[]; seed: string }): Generator<string> {
  const start = createHash('sha256').update(input.seed).digest().readUInt32BE(0) % SUBNETS_PER_RANGE;
  for (const range of STACK_RANGES) {
    for (let step = 0; step < SUBNETS_PER_RANGE; step += 1) {
      const offset = ((start + step) % SUBNETS_PER_RANGE) * SUBNET_SIZE;
      const subnet = `${range}.${Math.floor(offset / 256)}.${offset % 256}/${SUBNET_PREFIX}`;
      if (!input.taken.some((cidr) => cidrOverlaps(cidr, subnet))) yield subnet;
    }
  }
}

/** `0000D50A` in `/proc/net/route` is 10.213.0.0: little-endian hex. */
function littleEndianOctets(hex: string): number[] {
  return (hex.match(/../g) ?? []).map((byte) => parseInt(byte, 16)).reverse();
}

/** Parses `/proc/net/route` into CIDR ranges. */
export function parseRouteTable(text: string): string[] {
  return text
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 8)
    .map((fields) => {
      const mask = littleEndianOctets(fields[7]).map((octet) => octet.toString(2)).join('');
      return `${littleEndianOctets(fields[1]).join('.')}/${mask.replaceAll('0', '').length}`;
    });
}

export interface HostRouteDeps {
  interfaces: typeof networkInterfaces;
  /** null where the platform has no route table file. */
  readRouteTable: () => Promise<string | null>;
}

/**
 * The address ranges that the host already reaches. The default route and its
 * two halves (`0.0.0.0/1` and `128.0.0.0/1`, a full-tunnel VPN) are left out:
 * they name no network, and counting them would rule out every subnet.
 */
export async function hostRoutes(deps: Partial<HostRouteDeps> = {}): Promise<string[]> {
  const interfaces = deps.interfaces ?? networkInterfaces;
  const readRouteTable = deps.readRouteTable
    ?? (async () => (process.platform === 'linux' ? readFile(ROUTE_TABLE_PATH, 'utf-8') : null));
  const addresses = Object.values(interfaces()).flatMap((entries) => entries ?? []);
  const table = await readRouteTable();
  return [
    ...addresses.flatMap((address) => (address.family === 'IPv4' && address.cidr ? [address.cidr] : [])),
    ...(table === null ? [] : parseRouteTable(table)),
  ].filter((cidr) => Number(cidr.split('/')[1]) > 1);
}

interface ComposeConfig {
  name?: string;
  networks?: Record<string, Record<string, unknown> | null>;
}

/** A network that the project did not configure: nothing but its name, an empty `ipam` and the bridge driver. */
function isPlainNetwork(network: Record<string, unknown> | null): network is Record<string, unknown> & { name: string } {
  if (typeof network?.name !== 'string') return false;
  return Object.entries(network).every(([key, value]) =>
    key === 'name'
    || (key === 'driver' && value === 'bridge')
    || (key === 'ipam' && typeof value === 'object' && Object.keys(value ?? {}).length === 0));
}

export interface PrepareStackNetworksDeps {
  /** Runs `docker <args>`, resolves with stdout and rejects when it fails. */
  docker: (args: string[], options: { cwd?: string }) => Promise<string>;
  listNetworks: () => Promise<BridgeNetwork[]>;
  readPools: () => Promise<unknown[] | null>;
  hostRoutes: () => Promise<string[]>;
}

async function runDocker(args: string[], options: { cwd?: string }): Promise<string> {
  const docker = resolveHostTool('docker');
  if (docker === null) throw new Error('docker not found');
  const { stdout } = await execFileAsync(docker, args, {
    ...options,
    encoding: 'utf8',
    timeout: DOCKER_TIMEOUT_MS,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Creates one network and returns its subnet, or null when somebody else created it in the meantime. */
async function createNetwork(
  network: { project: string; key: string; name: string },
  taken: readonly string[],
  docker: PrepareStackNetworksDeps['docker'],
): Promise<string | null> {
  let attempts = 0;
  for (const subnet of pickSubnets({ taken, seed: network.name })) {
    if (attempts === MAX_CREATE_ATTEMPTS) throw new Error(`Docker refused ${attempts} subnets for ${network.name}`);
    attempts += 1;
    try {
      await docker([
        'network', 'create', '--driver', 'bridge', '--subnet', subnet,
        '--label', `com.docker.compose.project=${network.project}`,
        '--label', `com.docker.compose.network=${network.key}`,
        network.name,
      ], {});
      return subnet;
    } catch (error) {
      const text = errorText(error);
      if (/already exists/i.test(text)) return null;
      if (!/pool overlaps with other one on this address space/i.test(text)) throw error;
    }
  }
  throw new Error(`No free subnet for ${network.name}`);
}

/**
 * Creates the plain networks that a compose file declares and that do not exist
 * yet, each with a subnet outside Docker's pools. Call it right before
 * `docker compose up`, with `projectName` only when that `up` passes `-p`.
 * Never throws: `skipped` says why it stopped.
 */
export async function prepareStackNetworks(
  input: { composeFile: string; projectName?: string },
  deps: Partial<PrepareStackNetworksDeps> = {},
): Promise<{ created: string[]; skipped?: string }> {
  const docker = deps.docker ?? runDocker;
  const created: string[] = [];
  try {
    const projectArgs = input.projectName === undefined ? [] : ['-p', input.projectName];
    const config = JSON.parse(await docker(
      ['compose', '-f', input.composeFile, ...projectArgs, 'config', '--format', 'json'],
      { cwd: dirname(input.composeFile) },
    )) as ComposeConfig;
    const project = config.name ?? '';
    if (!COMPOSE_PROJECT_RE.test(project)) throw new Error('invalid compose project name');

    const plain = Object.entries(config.networks ?? {}).flatMap(([key, network]) =>
      (isPlainNetwork(network) && CONTAINER_NAME_RE.test(network.name) ? [{ project, key, name: network.name }] : []));
    if (plain.length === 0) return { created };

    const [networks, pools, routes] = await Promise.all([
      (deps.listNetworks ?? listBridgeNetworks)(),
      (deps.readPools ?? readDockerDaemonPools)(),
      (deps.hostRoutes ?? hostRoutes)(),
    ]);
    const existing = new Set(networks.map((network) => network.name));
    const taken = [...routes, ...networks.flatMap((network) => network.subnets), ...dockerPoolRanges(pools)];
    for (const network of plain) {
      if (existing.has(network.name)) continue;
      const subnet = await createNetwork(network, taken, docker);
      if (subnet === null) continue;
      taken.push(subnet);
      created.push(network.name);
    }
    return { created };
  } catch (error) {
    const skipped = errorText(error);
    console.warn(`[stack-subnets] ${input.composeFile}: Docker Compose creates the network itself (${skipped.split('\n')[0]})`);
    return { created, skipped };
  }
}
