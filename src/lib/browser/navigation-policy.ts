/**
 * Browser navigation policy (PAN-6042 D-8, §5.4).
 *
 * The server Chromium is a loopback peer the dashboard trusts as the operator
 * (`remote-request-gate.ts` rule 4), so a page it loads from the dashboard's
 * origin could call every route as admin. This module decides which addresses
 * no tab may load, and which private addresses agents may not load.
 *
 * Hard blocks, for every tab and every request type:
 *   - ports on any host: the dashboard API port(s), the Vite dev port, the
 *     supervisor (API port + 1), CLIProxy (8317) and the key proxy (12436);
 *   - hosts on any port: the default-port trusted origins and the Traefik apex
 *     (`feature-*.` and `artifacts.` subdomains stay reachable);
 *   - link-local, cloud metadata and unspecified addresses.
 * Private-network blocks (`browser.agent_access.private_network`), only in the
 * agents profile and on tabs an agent drives:
 *   - `loopback` (default): RFC 1918, CGNAT, IPv6 ULA and `.local`, `.lan`,
 *     `.home.arpa`, `.internal` names; loopback stays reachable for dev servers;
 *   - `none`: also loopback and `localhost` / `*.localhost`;
 *   - `all`: nothing.
 *
 * Enforcement is request-level, so redirects, clicks, scripts, workers,
 * popups, subframes and WebSockets are covered:
 *   - layer 1, browser-wide at launch: a PAC script (`navigationPolicyPac`) that
 *     sends a blocked request to a dead proxy (`PROXY 127.0.0.1:9`), with
 *     `--proxy-bypass-list=<-loopback>` so loopback goes through the PAC too;
 *   - layer 2, per tab: `Network.setBlockedURLs` on the tab's CDP session
 *     (`applyTabBlocks`), which also sees trusted origins added after launch.
 * A tab that the desktop app shows as a real page has no PAC. There the patterns of
 * `partitionBlockPatterns` sit on the Electron session (apps/desktop/src/browser/partition-blocks.ts,
 * PAN-8474), because layer 2 alone misses workers, service workers and WebSockets.
 * Named URLs (`browser_open`, `browser_navigate`) are also checked up front,
 * DNS included (`checkAgentUrl`).
 */
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

import { AGENT_BROWSER_PROFILE_ID } from '@overdeck/contracts';

import type { BrowserAgentPrivateNetworkSetting } from '../config-yaml/browser.js';

export type PrivateNetworkSetting = BrowserAgentPrivateNetworkSetting;

export interface NavigationPolicyInput {
  readonly trustedOrigins: readonly string[];
  /** Ports blocked on every host. */
  readonly ports: readonly number[];
  /** Hostnames blocked on every port, lowercased without a trailing dot. */
  readonly blockedHosts: readonly string[];
  readonly privateNetwork: PrivateNetworkSetting;
}

export type AgentUrlCheck =
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false;
      readonly reason: 'scheme' | 'control_plane' | 'link_local' | 'private_network' | 'invalid';
    };

/** Where the PAC sends a blocked request; nothing listens on the discard port. */
export const DEAD_PROXY = 'PROXY 127.0.0.1:9';

const PRIVATE_NAME_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal'] as const;
const METADATA_HOSTS = ['metadata', 'metadata.google.internal'] as const;

// ── Host and address classification ──────────────────────────────────────

export function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function subnetList(subnets: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']>): BlockList {
  const list = new BlockList();
  for (const [network, prefix, type] of subnets) list.addSubnet(network, prefix, type);
  return list;
}

// BlockList checks IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`) against the IPv4 rules.
const LINK_LOCAL = subnetList([
  ['169.254.0.0', 16, 'ipv4'],
  ['fe80::', 10, 'ipv6'],
]);
const UNSPECIFIED = subnetList([
  ['0.0.0.0', 32, 'ipv4'],
  ['::', 128, 'ipv6'],
]);
const PRIVATE = subnetList([
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['fc00::', 7, 'ipv6'],
]);
const LOOPBACK = subnetList([
  ['127.0.0.0', 8, 'ipv4'],
  ['::1', 128, 'ipv6'],
]);

const ipType = (address: string): 'ipv4' | 'ipv6' | null => {
  const version = isIP(address);
  return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null;
};

const endsWithLabel = (host: string, suffix: string) => host === suffix.slice(1) || host.endsWith(suffix);

/** Why `host:port` is blocked under the policy, or null. `host` is normalized. */
export function blockReason(
  host: string,
  port: number,
  input: NavigationPolicyInput,
  options: { readonly privateRules: boolean },
): Exclude<AgentUrlCheck, { ok: true }>['reason'] | null {
  if (input.ports.includes(port)) return 'control_plane';
  if (input.blockedHosts.includes(host)) return 'control_plane';
  const type = ipType(host);
  if ((METADATA_HOSTS as readonly string[]).includes(host)) return 'link_local';
  if (type && (LINK_LOCAL.check(host, type) || UNSPECIFIED.check(host, type))) return 'link_local';
  if (!options.privateRules || input.privateNetwork === 'all') return null;
  if (type ? PRIVATE.check(host, type) : PRIVATE_NAME_SUFFIXES.some((suffix) => endsWithLabel(host, suffix))) {
    return 'private_network';
  }
  if (input.privateNetwork === 'none') {
    if (type ? LOOPBACK.check(host, type) : host === 'localhost' || host.endsWith('.localhost')) return 'private_network';
  }
  return null;
}

const defaultPort = (protocol: string) => (protocol === 'https:' || protocol === 'wss:' ? 443 : 80);

/**
 * Check a URL an agent names before navigating to it: only http(s) and
 * about:blank, the hard blocks, the private rules, then the same rules on every
 * address the host resolves to.
 */
export async function checkAgentUrl(
  url: string,
  input: NavigationPolicyInput,
  lookup: (host: string) => Promise<readonly string[]> = lookupAll,
): Promise<AgentUrlCheck> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.href === 'about:blank') return { ok: true, url: parsed.href };
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'scheme' };
  const host = normalizeHost(parsed.hostname);
  if (host === '') return { ok: false, reason: 'invalid' };
  const port = parsed.port === '' ? defaultPort(parsed.protocol) : Number(parsed.port);
  const options = { privateRules: true };
  const literal = blockReason(host, port, input, options);
  if (literal) return { ok: false, reason: literal };
  if (ipType(host) === null) {
    const addresses = await lookup(host).catch(() => [] as readonly string[]);
    for (const address of addresses) {
      const reason = blockReason(normalizeHost(address), port, input, options);
      if (reason) return { ok: false, reason };
    }
  }
  return { ok: true, url: parsed.href };
}

async function lookupAll(host: string): Promise<readonly string[]> {
  const results = await dnsLookup(host, { all: true, verbatim: true });
  return results.map((result) => result.address);
}

// ── Layer 2: per-tab CDP blocked URL patterns ────────────────────────────

/** Wildcard patterns of the hard blocks (`Network.setBlockedURLs` syntax). */
export function hardBlockPatterns(input: NavigationPolicyInput): string[] {
  const patterns = new Set<string>();
  for (const port of input.ports) patterns.add(`*://*:${port}/*`);
  for (const host of input.blockedHosts) {
    for (const name of [host, `${host}.`]) {
      patterns.add(`*://${name}/*`);
      patterns.add(`*://${name}:*`);
    }
  }
  for (const pattern of [
    '*://169.254.*',
    '*://[fe8*',
    '*://[fe9*',
    '*://[fea*',
    '*://[feb*',
    '*://metadata/*',
    '*://metadata:*',
    '*://metadata.google.internal*',
    '*://0.0.0.0*',
    '*://[::]*',
    '*://[::ffff:a9fe:*',
  ]) {
    patterns.add(pattern);
  }
  return [...patterns];
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Wildcard patterns of the private-network rule. IPv4 ranges are exact per second octet. */
export function privateBlockPatterns(setting: PrivateNetworkSetting): string[] {
  if (setting === 'all') return [];
  const patterns = [
    '*://10.*',
    ...range(16, 31).map((octet) => `*://172.${octet}.*`),
    '*://192.168.*',
    ...range(64, 127).map((octet) => `*://100.${octet}.*`),
    '*://[fc*',
    '*://[fd*',
    ...PRIVATE_NAME_SUFFIXES.flatMap((suffix) => [`*://*${suffix}/*`, `*://*${suffix}:*`, `*://*${suffix}./*`]),
  ];
  if (setting === 'none') {
    patterns.push(
      '*://localhost/*',
      '*://localhost:*',
      '*://localhost./*',
      '*://*.localhost/*',
      '*://*.localhost:*',
      '*://127.*',
      '*://[::1]*',
      '*://[::ffff:7f*',
    );
  }
  return patterns;
}

/**
 * The patterns a native tab's Electron session refuses (PAN-8474): like the server's Chromium, the
 * hard blocks for every profile, and the private ones for the agents profile.
 */
export function partitionBlockPatterns(input: NavigationPolicyInput, profileId: string): string[] {
  return [...hardBlockPatterns(input), ...(profileId === AGENT_BROWSER_PROFILE_ID ? privateBlockPatterns(input.privateNetwork) : [])];
}

/** The tab fields `applyTabBlocks` reads. */
export interface BlockableTab {
  readonly cdp: { send(method: string, params?: object): Promise<unknown> };
  readonly control: { readonly agentId: string | null };
  readonly profileId: string;
}

/** Whether a tab gets the private rule in layer 2: an agent drives it outside the agents profile. */
export const tabNeedsPrivateBlocks = (tab: Pick<BlockableTab, 'control' | 'profileId'>) =>
  tab.control.agentId !== null && tab.profileId !== AGENT_BROWSER_PROFILE_ID;

/** Each tab's document check (CP-6A): the policy and private rule `applyTabBlocks` last applied. */
const documentBlocks = new WeakMap<object, (url: string) => boolean>();

/**
 * Whether a paused document request must fail instead of continuing (every redirect hop pauses
 * again). P2's document-fetch.ts and P8's navigation-gate.ts, the tab's document `Fetch`
 * consumers, ask this before they continue a request.
 */
export function isBlockedDocument(tab: object, url: string): boolean {
  return documentBlocks.get(tab)?.(url) ?? false;
}

/** Layer 2: block the hard patterns, plus the private ones while an agent drives a tab outside the agents profile. */
export async function applyTabBlocks(tab: BlockableTab, input: NavigationPolicyInput): Promise<void> {
  const privateRules = tabNeedsPrivateBlocks(tab);
  const urls = [...hardBlockPatterns(input), ...(privateRules ? privateBlockPatterns(input.privateNetwork) : [])];
  documentBlocks.set(tab, (url) => {
    const parsed = URL.parse(url);
    if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
    const port = parsed.port === '' ? defaultPort(parsed.protocol) : Number(parsed.port);
    return blockReason(normalizeHost(parsed.hostname), port, input, { privateRules: privateRules || tab.profileId === AGENT_BROWSER_PROFILE_ID }) !== null;
  });
  await tab.cdp.send('Network.enable');
  await tab.cdp.send('Network.setBlockedURLs', { urls });
}

// ── Layer 1: browser-wide PAC ────────────────────────────────────────────

/**
 * PAC source for the whole browser process. It reads the port from `url`,
 * normalizes `host`, and uses `isInNet`, which resolves names, for the IPv4
 * ranges, so a name that resolves to a blocked address is caught too.
 */
export function navigationPolicyPac(input: NavigationPolicyInput, options: { readonly privateNetwork: boolean }): string {
  const setting = options.privateNetwork ? input.privateNetwork : 'all';
  const config = {
    ports: [...new Set(input.ports)],
    hosts: [...new Set(input.blockedHosts)],
    privateRules: setting !== 'all',
    loopback: setting === 'none',
    suffixes: PRIVATE_NAME_SUFFIXES,
  };
  return `var POLICY = ${JSON.stringify(config)};
var DEAD = ${JSON.stringify(DEAD_PROXY)};
function ends(h, s) { return h === s.slice(1) || (h.length > s.length && h.slice(-s.length) === s); }
function mappedV4(h) {
  var m = /^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/.exec(h);
  if (m) return m[1];
  m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (!m) return null;
  var a = parseInt(m[1], 16), b = parseInt(m[2], 16);
  return (a >> 8) + "." + (a & 255) + "." + (b >> 8) + "." + (b & 255);
}
function inV4(h, nets) {
  for (var i = 0; i < nets.length; i++) if (isInNet(h, nets[i][0], nets[i][1])) return true;
  return false;
}
var LINK_LOCAL_V4 = [["169.254.0.0", "255.255.0.0"], ["0.0.0.0", "255.255.255.255"]];
var PRIVATE_V4 = [["10.0.0.0", "255.0.0.0"], ["172.16.0.0", "255.240.0.0"], ["192.168.0.0", "255.255.0.0"], ["100.64.0.0", "255.192.0.0"]];
var LOOPBACK_V4 = [["127.0.0.0", "255.0.0.0"]];
function FindProxyForURL(url, host) {
  var m = /^([a-z][a-z0-9+.-]*):\\/\\/(?:[^@\\/?#]*@)?(\\[[^\\]]*\\]|[^:\\/?#]*)(?::(\\d+))?/i.exec(url);
  var scheme = m ? m[1].toLowerCase() : "";
  var h = String(host || (m ? m[2] : "")).toLowerCase().replace(/^\\[|\\]$/g, "").replace(/\\.+$/, "");
  var port = m && m[3] ? parseInt(m[3], 10) : (scheme === "https" || scheme === "wss" ? 443 : 80);
  if (POLICY.ports.indexOf(port) >= 0) return DEAD;
  if (POLICY.hosts.indexOf(h) >= 0) return DEAD;
  if (h === "metadata" || h === "metadata.google.internal" || h === "::") return DEAD;
  var v6 = h.indexOf(":") >= 0;
  var v4 = v6 ? mappedV4(h) : h;
  if (v6 && !v4 && /^fe[89ab]/.test(h)) return DEAD;
  if (v4 && inV4(v4, LINK_LOCAL_V4)) return DEAD;
  if (!POLICY.privateRules) return "DIRECT";
  if (v6 && !v4 && /^f[cd]/.test(h)) return DEAD;
  for (var i = 0; i < POLICY.suffixes.length; i++) if (ends(h, POLICY.suffixes[i])) return DEAD;
  if (v4 && inV4(v4, PRIVATE_V4)) return DEAD;
  if (POLICY.loopback) {
    if (h === "localhost" || ends(h, ".localhost") || h === "::1") return DEAD;
    if (v4 && inV4(v4, LOOPBACK_V4)) return DEAD;
  }
  return "DIRECT";
}
`;
}

/** Chromium launch arguments that install the PAC for a browser process. */
export function navigationPolicyArgs(input: NavigationPolicyInput, options: { readonly privateNetwork: boolean }): string[] {
  const pac = Buffer.from(navigationPolicyPac(input, options), 'utf8').toString('base64');
  return [
    `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${pac}`,
    // Chromium sends loopback around any proxy unless the bypass list removes the implicit rule.
    '--proxy-bypass-list=<-loopback>',
  ];
}

// ── Input ────────────────────────────────────────────────────────────────

export interface NavigationPolicySources {
  readonly env: NodeJS.ProcessEnv;
  readonly trustedOrigins: readonly string[];
  readonly dashboardPort: number;
  readonly dashboardApiPort: number;
  readonly traefikDomain: string;
  readonly cliproxyPort: number;
  readonly keyProxyPort: number;
  readonly privateNetwork: PrivateNetworkSetting;
}

/** Build the policy input from its sources (pure; see `defaultNavigationPolicyInput`). */
export function buildNavigationPolicyInput(sources: NavigationPolicySources): NavigationPolicyInput {
  const bound = Number.parseInt(sources.env.API_PORT ?? sources.env.PORT ?? '3011', 10);
  const apiPorts = [...new Set([bound, sources.dashboardApiPort].filter((port) => Number.isInteger(port) && port > 0))];
  const ports = new Set<number>([...apiPorts, ...apiPorts.map((port) => port + 1), sources.dashboardPort, sources.cliproxyPort, sources.keyProxyPort]);
  const hosts = new Set<string>();
  for (const origin of sources.trustedOrigins) {
    try {
      const url = new URL(origin);
      if (url.port === '') hosts.add(normalizeHost(url.hostname));
    } catch {
      // An unparseable origin names no host.
    }
  }
  if (sources.traefikDomain) hosts.add(normalizeHost(sources.traefikDomain));
  return {
    trustedOrigins: sources.trustedOrigins,
    ports: [...ports].filter((port) => Number.isInteger(port) && port > 0).sort((a, b) => a - b),
    blockedHosts: [...hosts].filter((host) => host !== ''),
    privateNetwork: sources.privateNetwork,
  };
}

/** The live policy input: trusted origins, platform ports, CLIProxy, the key proxy and `browser.agent_access`. */
export async function defaultNavigationPolicyInput(): Promise<NavigationPolicyInput> {
  const [{ getTrustedOrigins }, { readPlatformConfig }, { CLIPROXY_PORT }, { OPENAI_COMPATIBLE_PROXY_PORT }, { readBrowserConfig }] =
    await Promise.all([
      import('../../dashboard/server/routes/origin-validation.js'),
      import('../platform-lifecycle.js'),
      import('../cliproxy.js'),
      import('../openai-compatible-proxy.js'),
      import('./config.js'),
    ]);
  const platform = readPlatformConfig();
  return buildNavigationPolicyInput({
    env: process.env,
    trustedOrigins: getTrustedOrigins(),
    dashboardPort: platform.dashboardPort,
    dashboardApiPort: platform.dashboardApiPort,
    traefikDomain: platform.traefikDomain,
    cliproxyPort: CLIPROXY_PORT,
    keyProxyPort: OPENAI_COMPATIBLE_PROXY_PORT,
    privateNetwork: readBrowserConfig().agentAccess.privateNetwork,
  });
}
