/**
 * PAN-4927 W-INJ1 (PAN-4932): the `mcp:` block in config.yaml. Normalization never throws.
 *
 * `agents` turns the `overdeck` MCP server for managed agents on or off (default on).
 * `public.enabled` is read by W-FUN1; this item only adds and normalizes it.
 * `public.relay` (PAN-5492 W-1) is the overdeck.ai relay switch and this machine's relay
 * hostname. A hostname that is not `<label>.mcp.overdeck.ai` (after lowercasing) is ignored.
 * `public.relay.shared` (PAN-6240) opts this machine in to the shared address mcp.overdeck.ai
 * (default off). `public.relay.shared_auto_approve` approves sign-ins through that address at
 * `read`, `message` or `operate` without a person; any other value, `approve` included, is null.
 */
import { RELAY_HOSTNAME_RE } from '@overdeck/contracts';

/** Raw `mcp:` block as it appears in config.yaml. Every field is optional. */
export interface McpYamlConfig {
  agents?: boolean;
  public?: {
    enabled?: boolean;
    relay?: {
      enabled?: boolean;
      hostname?: string | null;
      shared?: boolean;
      shared_auto_approve?: SharedAutoApproveLevel | null;
    };
  };
}

/** The standing-approval levels for sign-ins through the shared address (PAN-6240 D-16). */
export type SharedAutoApproveLevel = 'read' | 'message' | 'operate';
const SHARED_AUTO_APPROVE_LEVELS: ReadonlySet<unknown> = new Set<SharedAutoApproveLevel>(['read', 'message', 'operate']);

export interface NormalizedMcpConfig {
  agents: boolean;
  public: {
    enabled: boolean;
    relay: {
      enabled: boolean;
      hostname: string | null;
      shared: boolean;
      sharedAutoApprove: SharedAutoApproveLevel | null;
    };
  };
}

export function defaultMcpConfig(): NormalizedMcpConfig {
  return {
    agents: true,
    public: { enabled: false, relay: { enabled: false, hostname: null, shared: false, sharedAutoApprove: null } },
  };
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
  if (typeof relay['shared'] === 'boolean') result.public.relay.shared = relay['shared'];
  if ('shared_auto_approve' in relay) {
    const level = relay['shared_auto_approve'];
    result.public.relay.sharedAutoApprove = SHARED_AUTO_APPROVE_LEVELS.has(level) ? (level as SharedAutoApproveLevel) : null;
  }
}
