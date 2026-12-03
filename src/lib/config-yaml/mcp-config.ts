/**
 * PAN-4927 W-INJ1 (PAN-4932): the `mcp:` block in config.yaml. Normalization never throws.
 *
 * `agents` turns the `overdeck` MCP server for managed agents on or off (default on).
 * `public.enabled` is read by W-FUN1; this item only adds and normalizes it.
 * `public.relay` (PAN-5492 W-1) is the overdeck.ai relay switch and this machine's relay
 * hostname. A hostname that is not `<label>.mcp.overdeck.ai` (after lowercasing) is ignored.
 */
import { RELAY_HOSTNAME_RE } from '@overdeck/contracts';

/** Raw `mcp:` block as it appears in config.yaml. Every field is optional. */
export interface McpYamlConfig {
  agents?: boolean;
  public?: { enabled?: boolean; relay?: { enabled?: boolean; hostname?: string | null } };
}

export interface NormalizedMcpConfig {
  agents: boolean;
  public: { enabled: boolean; relay: { enabled: boolean; hostname: string | null } };
}

export function defaultMcpConfig(): NormalizedMcpConfig {
  return { agents: true, public: { enabled: false, relay: { enabled: false, hostname: null } } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Fold one layer's `mcp:` block onto the merged value. Non-boolean values are ignored. */
export function mergeMcpConfig(result: NormalizedMcpConfig, config: { mcp?: McpYamlConfig } | null): void {
  const raw: unknown = config?.mcp;
  if (!isPlainObject(raw)) return;
  if (typeof raw['agents'] === 'boolean') result.agents = raw['agents'];
  const pub = raw['public'];
  if (!isPlainObject(pub)) return;
  if (typeof pub['enabled'] === 'boolean') result.public.enabled = pub['enabled'];
  const relay = pub['relay'];
  if (!isPlainObject(relay)) return;
  if (typeof relay['enabled'] === 'boolean') result.public.relay.enabled = relay['enabled'];
  const hostname = relay['hostname'];
  if (hostname === null) {
    result.public.relay.hostname = null;
  } else if (typeof hostname === 'string') {
    const lower = hostname.toLowerCase();
    if (RELAY_HOSTNAME_RE.test(lower)) result.public.relay.hostname = lower;
  }
}
