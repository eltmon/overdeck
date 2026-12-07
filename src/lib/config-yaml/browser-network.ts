/**
 * `browser.network` in ~/.overdeck/config.yaml (PAN-6047 WI-18, PRD §5.11).
 *
 * ```yaml
 * browser:
 *   network:
 *     port_discovery: true          # T3-4
 *     localhost_labels: false       # ORCA-26
 *     linked_routing: linked        # linked | local (ORCA-27)
 *     linked_routing_exceptions: [] # environment ids that always browse from this machine
 *     remote_agents: true           # ORCA-24 bridge
 *     remote_agents_exceptions: []  # environment ids that never get a bridge
 *     upstream_proxy:               # ORCA-30, read on the machine that dials
 *       url: ""                     # http(s):// or socks5://; empty = environment
 *       bypass: ""                  # Chromium bypass-list syntax
 *     phone_tunnel: true            # PAN-6051 T3-41: paired phones open loopback dev servers natively
 * ```
 *
 * Unlike the rest of `browser:`, an invalid value here does not fail the load: it falls back to
 * the current value with one warning per key. The settings door validates strictly instead
 * ({@link validateBrowserNetworkInput}), so a bad value is a 400 there.
 */
import {
  BROWSER_LINKED_ROUTINGS,
  BROWSER_UPSTREAM_PROXY_SCHEMES,
  type BrowserLinkedRouting,
  type BrowserNetworkSettings,
} from '@overdeck/contracts';

export interface YamlBrowserNetworkConfig {
  port_discovery?: boolean;
  localhost_labels?: boolean;
  linked_routing?: BrowserLinkedRouting;
  linked_routing_exceptions?: string[];
  remote_agents?: boolean;
  remote_agents_exceptions?: string[];
  upstream_proxy?: { url?: string; bypass?: string };
  phone_tunnel?: boolean;
}

export type NormalizedBrowserNetwork = BrowserNetworkSettings;

export const DEFAULT_BROWSER_NETWORK: NormalizedBrowserNetwork = {
  portDiscovery: true,
  localhostLabels: false,
  linkedRouting: 'linked',
  linkedRoutingExceptions: [],
  remoteAgents: true,
  remoteAgentsExceptions: [],
  upstreamProxy: { url: '', bypass: '' },
  phoneTunnel: true,
};

/** The YAML key under `browser.network` of each settings field. */
export const BROWSER_NETWORK_YAML_KEYS = {
  portDiscovery: 'port_discovery',
  localhostLabels: 'localhost_labels',
  linkedRouting: 'linked_routing',
  linkedRoutingExceptions: 'linked_routing_exceptions',
  remoteAgents: 'remote_agents',
  remoteAgentsExceptions: 'remote_agents_exceptions',
  upstreamProxy: 'upstream_proxy',
  phoneTunnel: 'phone_tunnel',
} as const satisfies Record<keyof NormalizedBrowserNetwork, keyof YamlBrowserNetworkConfig>;

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isEnvironmentIdList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim() !== '');

/** Empty, or an absolute URL whose scheme is http, https, socks or socks5. */
export function isUpstreamProxyUrl(value: string): boolean {
  if (value.trim() === '') return true;
  const url = URL.parse(value.trim());
  return url !== null && (BROWSER_UPSTREAM_PROXY_SCHEMES as readonly string[]).includes(url.protocol) && url.hostname !== '';
}

/** A value for a warning; a URL's `user:password@` part (a proxy credential) is never printed. */
const describe = (value: unknown): string => {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.replace(/\/\/[^/@\s"]*@/g, '//***@');
};

/** Folds one layer's `browser.network` block onto `current`, warning once per invalid key. */
export function normalizeBrowserNetwork(
  raw: unknown,
  current: NormalizedBrowserNetwork,
  warn: (message: string) => void = (message) => console.warn(message),
): NormalizedBrowserNetwork {
  if (raw === undefined || raw === null) return current;
  if (!isMapping(raw)) {
    warn(`config.yaml: browser.network must be a mapping (got: ${describe(raw)}); using the defaults`);
    return current;
  }
  const next = { ...current, upstreamProxy: { ...current.upstreamProxy } };
  const invalid = (key: string, expected: string, value: unknown, fallback: unknown): void =>
    warn(`config.yaml: browser.network.${key} must be ${expected} (got: ${describe(value)}); using ${describe(fallback)}`);
  const bool = (key: 'portDiscovery' | 'localhostLabels' | 'remoteAgents' | 'phoneTunnel'): void => {
    const yamlKey = BROWSER_NETWORK_YAML_KEYS[key];
    const value = raw[yamlKey];
    if (value === undefined) return;
    if (typeof value === 'boolean') next[key] = value;
    else invalid(yamlKey, 'true or false', value, next[key]);
  };
  const list = (key: 'linkedRoutingExceptions' | 'remoteAgentsExceptions'): void => {
    const yamlKey = BROWSER_NETWORK_YAML_KEYS[key];
    const value = raw[yamlKey];
    if (value === undefined) return;
    if (isEnvironmentIdList(value)) next[key] = value.map((entry) => entry.trim());
    else invalid(yamlKey, 'a list of environment ids', value, next[key]);
  };
  bool('portDiscovery');
  bool('localhostLabels');
  bool('remoteAgents');
  bool('phoneTunnel');
  list('linkedRoutingExceptions');
  list('remoteAgentsExceptions');
  const routing = raw.linked_routing;
  if (routing !== undefined) {
    if ((BROWSER_LINKED_ROUTINGS as readonly unknown[]).includes(routing)) next.linkedRouting = routing as BrowserLinkedRouting;
    else invalid('linked_routing', `one of ${BROWSER_LINKED_ROUTINGS.join(', ')}`, routing, next.linkedRouting);
  }
  const proxy = raw.upstream_proxy;
  if (proxy !== undefined && proxy !== null) {
    if (!isMapping(proxy)) {
      invalid('upstream_proxy', 'a mapping', proxy, next.upstreamProxy);
    } else {
      if (proxy.url !== undefined && proxy.url !== null) {
        if (typeof proxy.url === 'string' && isUpstreamProxyUrl(proxy.url)) next.upstreamProxy.url = proxy.url.trim();
        else invalid('upstream_proxy.url', 'empty or an http, https, socks or socks5 URL', proxy.url, next.upstreamProxy.url);
      }
      if (proxy.bypass !== undefined && proxy.bypass !== null) {
        if (typeof proxy.bypass === 'string') next.upstreamProxy.bypass = proxy.bypass.trim();
        else invalid('upstream_proxy.bypass', 'a string', proxy.bypass, next.upstreamProxy.bypass);
      }
    }
  }
  return next;
}

/** The settings door's network input: any subset of the fields, `upstreamProxy` partial too. */
export type BrowserNetworkInput = Partial<Omit<NormalizedBrowserNetwork, 'upstreamProxy'>> & {
  readonly upstreamProxy?: Partial<NormalizedBrowserNetwork['upstreamProxy']>;
};

/** A `browser.network.*` path and the YAML value to write there. */
export interface BrowserNetworkWrite {
  readonly path: readonly [string] | readonly [string, string];
  readonly value: unknown;
}

/**
 * Validates a settings-door `network` input strictly and returns the YAML writes it makes,
 * or throws an `Error` whose message names the bad field.
 */
export function validateBrowserNetworkInput(input: unknown): BrowserNetworkWrite[] {
  const fields = Object.keys(BROWSER_NETWORK_YAML_KEYS);
  if (!isMapping(input)) throw new Error(`network must be an object with any of ${fields.join(', ')}`);
  const unknownKey = Object.keys(input).find((key) => !fields.includes(key));
  if (unknownKey !== undefined) throw new Error(`network.${unknownKey} is not a setting; expected one of ${fields.join(', ')}`);
  const writes: BrowserNetworkWrite[] = [];
  for (const key of ['portDiscovery', 'localhostLabels', 'remoteAgents', 'phoneTunnel'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new Error(`network.${key} must be true or false`);
    writes.push({ path: [BROWSER_NETWORK_YAML_KEYS[key]], value });
  }
  for (const key of ['linkedRoutingExceptions', 'remoteAgentsExceptions'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!isEnvironmentIdList(value)) throw new Error(`network.${key} must be a list of environment ids`);
    writes.push({ path: [BROWSER_NETWORK_YAML_KEYS[key]], value: value.map((entry) => entry.trim()) });
  }
  if (input.linkedRouting !== undefined) {
    if (!(BROWSER_LINKED_ROUTINGS as readonly unknown[]).includes(input.linkedRouting)) {
      throw new Error(`network.linkedRouting must be one of ${BROWSER_LINKED_ROUTINGS.join(', ')}`);
    }
    writes.push({ path: ['linked_routing'], value: input.linkedRouting });
  }
  const proxy = input.upstreamProxy;
  if (proxy !== undefined) {
    if (!isMapping(proxy)) throw new Error('network.upstreamProxy must be an object with url and/or bypass');
    const extra = Object.keys(proxy).find((key) => key !== 'url' && key !== 'bypass');
    if (extra !== undefined) throw new Error(`network.upstreamProxy.${extra} is not a setting; expected url or bypass`);
    if (proxy.url !== undefined) {
      if (typeof proxy.url !== 'string' || !isUpstreamProxyUrl(proxy.url)) {
        throw new Error('network.upstreamProxy.url must be empty or an http, https, socks or socks5 URL');
      }
      writes.push({ path: ['upstream_proxy', 'url'], value: proxy.url.trim() });
    }
    if (proxy.bypass !== undefined) {
      if (typeof proxy.bypass !== 'string') throw new Error('network.upstreamProxy.bypass must be a string');
      writes.push({ path: ['upstream_proxy', 'bypass'], value: proxy.bypass.trim() });
    }
  }
  if (writes.length === 0) throw new Error(`network must set at least one of ${fields.join(', ')}`);
  return writes;
}
