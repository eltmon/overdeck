/**
 * Docker bridge-network pool accounting (PAN-3053).
 *
 * Docker's predefined address pools cap how many bridge networks they can serve
 * on a host at once. Every bridge network whose subnet lies in one of the pools
 * consumes a slot regardless of who created it, so the only correct count is
 * host-wide — not the subset matching one project's naming convention. A network
 * with a subnet outside the pools takes no slot (PAN-8174).
 *
 * The original detector counted only `overdeck-feature-*_devnet` and compared
 * that against the ~31-network limit. On a host at 31/31 it saw 12 and reported
 * healthy while every workspace rebuild failed with "all predefined address
 * pools have been fully subnetted". The per-project breakdown survives here as
 * diagnostic detail on the message; the threshold is taken on the total.
 */

import { execFile } from 'node:child_process';
import { promises as fsp } from 'fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from './paths.js';
import { RALLY_ID } from './issue-id-pattern.js';

const execFileAsync = promisify(execFile);

/**
 * Usable bridge networks under Docker's built-in default pools
 * (`172.17.0.0/12` size 16 plus `192.168.0.0/16` size 20). Measured on an
 * exhausted host: `docker network create` began refusing at 31 total bridge
 * networks, counting the built-in `bridge` network itself.
 */
export const DEFAULT_DOCKER_BRIDGE_POOL_LIMIT = 31;

/** Free slots remaining at which the pool is reported as under pressure. */
const BRIDGE_POOL_WARNING_HEADROOM = 5;

/** Docker's built-in default pools; `172.16.0.0/16` is not among them. */
const BUILT_IN_POOL_RANGES: readonly string[] = [
  ...Array.from({ length: 15 }, (_, i) => `172.${17 + i}.0.0/16`),
  '192.168.0.0/16',
];

export const DOCKER_DAEMON_JSON_PATH = '/etc/docker/daemon.json';

export interface BridgePoolGroup {
  /** Display label, e.g. `overdeck-feature-*`, `myn-feature-*`, or `other`. */
  label: string;
  count: number;
}

export interface BridgePoolPressure {
  /** Every bridge network on the host that uses the pool — the quantity its limit governs. */
  total: number;
  /** Slots the host's pool configuration actually provides. */
  limit: number;
  /** Slots left before `docker network create` fails; never negative. */
  headroom: number;
  /** Within `BRIDGE_POOL_WARNING_HEADROOM` slots of the limit. */
  underPressure: boolean;
  /** At or over the limit — new workspace stacks cannot be created. */
  exhausted: boolean;
  /** Per-project breakdown, largest group first, for diagnosis. */
  groups: BridgePoolGroup[];
}

/** `overdeck-feature-pan-2997_devnet`, `myn-feature-min-852_default`, … */
const FEATURE_NETWORK_RE = new RegExp(`^(.+?)-feature-(?:${RALLY_ID}|[a-z0-9]+-\\d+)_(?:devnet|default)$`, 'i');

function parseIpv4Cidr(cidr: string): { address: number; prefix: number } | null {
  const match = cidr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!match) return null;
  const [a, b, c, d, prefix] = match.slice(1).map(Number);
  if ([a, b, c, d].some((octet) => octet > 255) || prefix > 32) return null;
  return { address: a * 2 ** 24 + b * 2 ** 16 + c * 2 ** 8 + d, prefix };
}

/** Whether two IPv4 ranges share an address; false when either is not IPv4 CIDR. */
export function cidrOverlaps(a: string, b: string): boolean {
  const left = parseIpv4Cidr(a);
  const right = parseIpv4Cidr(b);
  if (!left || !right) return false;
  const blockSize = 2 ** (32 - Math.min(left.prefix, right.prefix));
  return Math.floor(left.address / blockSize) === Math.floor(right.address / blockSize);
}

/** The IPv4 ranges Docker carves its networks from: the declared pools, else the built-in ones. */
export function dockerPoolRanges(pools: unknown[] | null): string[] {
  const declared = (pools ?? [])
    .map((pool) => (pool as { base?: unknown } | null)?.base)
    .filter((base): base is string => typeof base === 'string' && parseIpv4Cidr(base) !== null);
  return declared.length > 0 ? declared : [...BUILT_IN_POOL_RANGES];
}

export interface BridgeNetwork {
  name: string;
  /** `com.docker.compose.project`, or empty. */
  composeProject: string;
  /** `com.docker.compose.network`, or empty. */
  composeNetwork: string;
  /** IPv4 subnets in CIDR form. */
  subnets: string[];
  /** Names of the running containers on the network. */
  inUseBy: string[];
}

/** PAN-8174: a network uses a place in Docker's pool exactly when its subnet overlaps a pool range. */
export function usesDockerPool(network: Pick<BridgeNetwork, 'subnets'>, pools: unknown[] | null): boolean {
  const ranges = dockerPoolRanges(pools);
  return network.subnets.some((subnet) => ranges.some((range) => cidrOverlaps(subnet, range)));
}

interface InspectedNetwork {
  Name: string;
  Labels?: Record<string, string> | null;
  IPAM?: { Config?: Array<{ Subnet?: string }> | null } | null;
  /** By container id; only running containers are listed. */
  Containers?: Record<string, { Name?: string }> | null;
}

/** Parses `docker network inspect --format '{{json .}}'`: one JSON object per line. */
export function parseBridgeNetworks(stdout: string): BridgeNetwork[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const network = JSON.parse(line) as InspectedNetwork;
      return {
        name: network.Name,
        composeProject: network.Labels?.['com.docker.compose.project'] ?? '',
        composeNetwork: network.Labels?.['com.docker.compose.network'] ?? '',
        subnets: (network.IPAM?.Config ?? [])
          .map((config) => config.Subnet ?? '')
          .filter((subnet) => parseIpv4Cidr(subnet) !== null),
        inUseBy: Object.values(network.Containers ?? {}).flatMap((container) => (container.Name ? [container.Name] : [])),
      };
    });
}

/** Every bridge network on the host. Throws when Docker cannot answer. */
export async function listBridgeNetworks(): Promise<BridgeNetwork[]> {
  const options = { timeout: 15_000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 } as const;
  const listed = await execFileAsync('docker', ['network', 'ls', '-q', '--filter', 'driver=bridge'], options);
  const ids = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (ids.length === 0) return [];
  try {
    const { stdout } = await execFileAsync('docker', ['network', 'inspect', '--format', '{{json .}}', ...ids], options);
    return parseBridgeNetworks(stdout);
  } catch (error) {
    // A network removed between the two calls makes inspect exit 1; the others
    // are still on stdout.
    const { code, stdout } = error as { code?: unknown; stdout?: string };
    if (code === 1 && stdout?.trim()) return parseBridgeNetworks(stdout);
    throw error;
  }
}

/** Names of the bridge networks that use a place in Docker's pool. */
export async function listPoolNetworkNames(pools: unknown[] | null): Promise<string[]> {
  const networks = await listBridgeNetworks();
  return networks.filter((network) => usesDockerPool(network, pools)).map((network) => network.name);
}

/**
 * Groups networks by the project prefix of their compose project name so the
 * message names which project is consuming the pool. Anything that is not a
 * workspace stack network (`bridge`, `overdeck`, a project's main stack) lands
 * in `other`.
 */
export function groupBridgeNetworkNames(names: string[]): BridgePoolGroup[] {
  const counts = new Map<string, number>();
  for (const name of names) {
    const match = name.match(FEATURE_NETWORK_RE);
    const label = match ? `${match[1]}-feature-*` : 'other';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * Capacity declared by `default-address-pools`: each pool yields
 * `2^(size - baseMaskBits)` subnets. Returns null when the config is absent or
 * malformed so the caller falls back to the measured default limit rather than
 * trusting a number it could not derive.
 */
export function bridgePoolLimitFromPools(pools: unknown[] | null): number | null {
  if (!Array.isArray(pools) || pools.length === 0) return null;

  let capacity = 0;
  for (const pool of pools) {
    const entry = pool as { base?: unknown; size?: unknown };
    if (typeof entry?.base !== 'string' || typeof entry?.size !== 'number') return null;
    const baseMask = Number(entry.base.split('/')[1]);
    if (!Number.isInteger(baseMask) || baseMask < 0 || baseMask > 32) return null;
    if (!Number.isInteger(entry.size) || entry.size < baseMask || entry.size > 32) return null;
    capacity += 2 ** (entry.size - baseMask);
  }
  return capacity > 0 ? capacity : null;
}

/** The pools the daemon itself reports, in the shape of daemon.json; null when it reports none or does not answer. */
async function askDaemonForPools(): Promise<unknown[] | null> {
  try {
    const { stdout } = await execFileAsync('docker', ['info', '--format', '{{json .DefaultAddressPools}}'], { timeout: 15_000, encoding: 'utf8' });
    const pools = JSON.parse(stdout) as Array<{ Base?: unknown; Size?: unknown }> | null;
    return Array.isArray(pools) ? pools.map((pool) => ({ base: pool.Base, size: Number(pool.Size) })) : null;
  } catch {
    return null;
  }
}

/**
 * Reads `default-address-pools` from daemon.json, and asks the daemon when the
 * file is missing or unreadable, because a rootless daemon or Docker Desktop
 * keeps its settings elsewhere (PAN-8174). Returns null when no pools are
 * declared — which is itself the signal that the host is on Docker's narrow
 * built-in pools.
 */
export async function readDockerDaemonPools(): Promise<unknown[] | null> {
  try {
    const text = await fsp.readFile(DOCKER_DAEMON_JSON_PATH, 'utf-8');
    const parsed = JSON.parse(text) as { 'default-address-pools'?: unknown };
    const pools = parsed['default-address-pools'];
    return Array.isArray(pools) ? pools : null;
  } catch {
    return askDaemonForPools();
  }
}

export function assessBridgePoolPressure(
  names: string[],
  limit: number = DEFAULT_DOCKER_BRIDGE_POOL_LIMIT,
): BridgePoolPressure {
  const total = names.length;
  const effectiveLimit = Math.max(1, limit);
  return {
    total,
    limit: effectiveLimit,
    headroom: Math.max(0, effectiveLimit - total),
    underPressure: total >= effectiveLimit - BRIDGE_POOL_WARNING_HEADROOM,
    exhausted: total >= effectiveLimit,
    groups: groupBridgeNetworkNames(names),
  };
}

/** `myn-feature-* 13, overdeck-feature-* 6, other 5` — empty when nothing to show. */
export function formatBridgePoolBreakdown(groups: BridgePoolGroup[]): string {
  return groups.map((group) => `${group.label} ${group.count}`).join(', ');
}

/** PAN-6752: the daemon's own refusal; the only reliable sign the pool is full. */
export const BRIDGE_POOL_EXHAUSTED_RE = /all predefined address pools have been fully subnetted/i;

export function isBridgePoolExhaustedError(text: string | null | undefined): boolean {
  return BRIDGE_POOL_EXHAUSTED_RE.test(text ?? '');
}

/**
 * FR-7: an error after which a rebuild already brought a stack down. Lives here
 * so the spawn gate needs no import from the eviction module.
 */
export const EVICTION_SPENT_PHRASE = 'Brought down the stopped stack of';

export function isEvictionSpentError(text: string | null | undefined): boolean {
  return (text ?? '').includes(EVICTION_SPENT_PHRASE);
}

/** How long a recorded refusal sets the limit. */
export const BRIDGE_POOL_REFUSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * PAN-6752: Docker skips pool subnets that overlap host routes, so it can refuse
 * a new network below the pool-derived limit. A refusal records the used places
 * at that moment so every process (patrol, doctor) learns the real limit.
 */
export interface BridgePoolRefusal {
  /** ISO time of the refusal. */
  at: string;
  /** Bridge networks that used the pool right after the refusal: the real limit. */
  total: number;
  /** The pool-derived limit (daemon.json or the default) when it was recorded. */
  poolLimit: number;
}

export function bridgePoolRefusalPath(): string {
  return join(getOverdeckHome(), 'cache', 'docker-bridge-pool-refusal.json');
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** null when missing, unreadable or malformed (every field checked). */
export async function readBridgePoolRefusal(path = bridgePoolRefusalPath()): Promise<BridgePoolRefusal | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(path, 'utf-8')) as Partial<BridgePoolRefusal> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const { at, total, poolLimit } = parsed;
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
    if (!isPositiveInteger(total) || !isPositiveInteger(poolLimit)) return null;
    return { at, total, poolLimit };
  } catch {
    return null;
  }
}

/** Writes via a temp file + rename; creates the cache dir. */
export async function writeBridgePoolRefusal(
  refusal: BridgePoolRefusal,
  path = bridgePoolRefusalPath(),
): Promise<void> {
  await fsp.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmp, `${JSON.stringify(refusal)}\n`, 'utf-8');
    await fsp.rename(tmp, path);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** FR-13: removes the record; never throws. */
export async function deleteBridgePoolRefusal(path = bridgePoolRefusalPath()): Promise<void> {
  try {
    await fsp.rm(path, { force: true });
  } catch {
    // A record that cannot be removed is ignored once disproven; nothing to do.
  }
}

export interface BridgePoolLimit {
  limit: number;
  /** Set when the learned limit applies. */
  refusal?: BridgePoolRefusal;
  /** The observed count is above refusal.total: the record is wrong (FR-13). */
  disproven?: boolean;
}

/** D7: min(poolLimit, refusal.total) while the refusal is valid. */
export function resolveBridgePoolLimit(input: {
  poolLimit: number;
  refusal: BridgePoolRefusal | null;
  observedTotal: number;
  nowMs: number;
}): BridgePoolLimit {
  const { poolLimit, refusal, observedTotal, nowMs } = input;
  if (!refusal) return { limit: poolLimit };
  const at = Date.parse(refusal.at);
  const valid = Number.isFinite(at)
    && nowMs - at >= 0 && nowMs - at < BRIDGE_POOL_REFUSAL_TTL_MS
    && refusal.poolLimit === poolLimit
    && observedTotal <= refusal.total
    && refusal.total > 0;
  if (valid) return { limit: Math.min(poolLimit, refusal.total), refusal };
  return observedTotal > refusal.total ? { limit: poolLimit, disproven: true } : { limit: poolLimit };
}

export interface RecordRefusalDeps {
  listPoolNetworkNames: (pools: unknown[] | null) => Promise<string[]>;
  readPools: () => Promise<unknown[] | null>;
  write: (refusal: BridgePoolRefusal) => Promise<void>;
  now: () => number;
}

/** FR-2: count the networks that use the pool and record the refusal. Never throws. */
export async function recordBridgePoolRefusal(
  deps: Partial<RecordRefusalDeps> = {},
): Promise<BridgePoolRefusal | null> {
  const listNames = deps.listPoolNetworkNames ?? listPoolNetworkNames;
  const readPools = deps.readPools ?? readDockerDaemonPools;
  const write = deps.write ?? ((refusal: BridgePoolRefusal) => writeBridgePoolRefusal(refusal));
  const now = deps.now ?? Date.now;
  try {
    const pools = await readPools();
    const total = (await listNames(pools)).length;
    if (total <= 0) return null;
    const refusal: BridgePoolRefusal = {
      at: new Date(now()).toISOString(),
      total,
      poolLimit: bridgePoolLimitFromPools(pools) ?? DEFAULT_DOCKER_BRIDGE_POOL_LIMIT,
    };
    await write(refusal);
    return refusal;
  } catch {
    return null;
  }
}
