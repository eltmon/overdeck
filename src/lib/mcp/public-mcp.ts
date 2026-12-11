/**
 * PAN-4927 W-FUN1 (PAN-4947): the opt-in public MCP surface through Tailscale Funnel.
 * The switch is `mcp.public.enabled` in the operator's global config.yaml only (a
 * project .pan.yaml can never turn it on). The gate reads it on every Funnel request,
 * so the value is cached until `invalidatePublicMcpConfig()`; a missing or broken
 * file reads as off. Overdeck prints the Funnel commands and never runs `tailscale`.
 *
 * PAN-5492 W-1: the cache holds the whole `mcp.public` block, relay switch and hostname
 * included, and `isPublicIngressOpen` is the one admission rule for Funnel and relay.
 *
 * PAN-6363: the tenth surface, `GET /mcp/bot-file`, serves a bot task's file link. Its
 * path is fixed and the capability token rides in the query, which `publicMcpSurface`
 * strips, so the exact-surface rule holds; it needs no new Funnel mount (`/mcp` covers it).
 *
 * This is the read side; the write door is `public-mcp-write.ts`. It must not import
 * `settings-api.ts`, because the request gate imports it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

import {
  defaultMcpConfig,
  mergeMcpConfig,
  type McpYamlConfig,
  type NormalizedMcpConfig,
  type SharedAutoApproveLevel,
} from '../config-yaml/mcp-config.js';
import { getOverdeckHome } from '../paths.js';
import { TRIGGER_FUNNEL_PORT, triggerDashboardPort } from '../triggers/setup.js';

export const PUBLIC_MCP_FUNNEL_PORT = TRIGGER_FUNNEL_PORT; // 8443, shared with /hooks
export const PUBLIC_MCP_MOUNTS = ['/mcp', '/.well-known', '/oauth'] as const;
export const PUBLIC_MCP_SURFACES: ReadonlySet<string> = new Set([
  'POST /mcp',
  'GET /.well-known/oauth-protected-resource',
  'GET /.well-known/oauth-protected-resource/mcp',
  'GET /.well-known/oauth-authorization-server',
  'POST /oauth/mcp/register',
  'GET /oauth/mcp/authorize',
  'GET /oauth/mcp/authorize/status',
  'POST /oauth/mcp/token',
  'POST /oauth/mcp/revoke',
  // PAN-6363 FR-6: a bot task's file link; the capability token rides in the query.
  'GET /mcp/bot-file',
]);

/** `METHOD rawPath` when it is exactly a public surface (D-4: no decoding, no normalization), else null. */
export function publicMcpSurface(method: string, url: string): string | null {
  const rawPath = url.split(/[?#]/, 1)[0];
  const surface = `${method} ${rawPath}`;
  return PUBLIC_MCP_SURFACES.has(surface) ? surface : null;
}

/**
 * How a public request reached the dashboard (PAN-5492 D-4): Tailscale Funnel, the overdeck.ai
 * relay at this machine's own address, or the relay's gateway at the shared address (PAN-6240).
 */
export type PublicIngress = 'funnel' | 'relay' | 'gateway';

type PublicMcpConfig = NormalizedMcpConfig['public'];

let cached: PublicMcpConfig | undefined;

/** The global-only `mcp.public` block, cached until `invalidatePublicMcpConfig()`; all off on any error. */
function publicMcpConfig(): PublicMcpConfig {
  if (cached !== undefined) return cached;
  try {
    const parsed = yaml.load(readFileSync(join(getOverdeckHome(), 'config.yaml'), 'utf8'));
    const merged = defaultMcpConfig();
    mergeMcpConfig(merged, parsed as { mcp?: McpYamlConfig } | null);
    cached = merged.public;
  } catch {
    cached = defaultMcpConfig().public;
  }
  return cached;
}

/** D-1: the global-only switch, cached until `invalidatePublicMcpConfig()`; false on any error. */
export function isPublicMcpEnabled(): boolean {
  return publicMcpConfig().enabled;
}

/** PAN-5492 W-1: `mcp.public.relay.enabled`. */
export function isPublicMcpRelayEnabled(): boolean {
  return publicMcpConfig().relay.enabled;
}

/** PAN-5492 W-1: this machine's relay hostname, lowercased, or null when unset or invalid. */
export function publicMcpRelayHostname(): string | null {
  return publicMcpConfig().relay.hostname;
}

/** PAN-6240: `mcp.public.relay.shared`, the opt-in to the shared address mcp.overdeck.ai. */
export function isPublicMcpSharedEnabled(): boolean {
  return publicMcpConfig().relay.shared;
}

/** PAN-6240 D-16: `mcp.public.relay.shared_auto_approve`, or null when unset or invalid. */
export function publicMcpSharedAutoApprove(): SharedAutoApproveLevel | null {
  return publicMcpConfig().relay.sharedAutoApprove;
}

/**
 * PAN-5492 D-5: the one admission rule. Funnel needs `mcp.public.enabled`; the relay also
 * needs `mcp.public.relay.enabled` and a valid relay hostname. The request gate and the
 * rate-limit and audit middleware both call it. PAN-6240: a `gateway` request (one the relay's
 * shared-address gateway opened) also needs `mcp.public.relay.shared`.
 */
export function isPublicIngressOpen(ingress: PublicIngress): boolean {
  const pub = publicMcpConfig();
  if (ingress === 'funnel') return pub.enabled;
  const relayOpen = pub.enabled && pub.relay.enabled && pub.relay.hostname !== null;
  return ingress === 'gateway' ? relayOpen && pub.relay.shared : relayOpen;
}

/**
 * PAN-6240 D-8: a gateway sign-in's token works only on gateway ingress, and only a gateway
 * sign-in's token works there. True when `POST /mcp` must refuse the request.
 */
export function gatewayBindingRefused(ingress: PublicIngress | null, publicIngress: 'gateway' | undefined): boolean {
  return ingress === 'gateway' ? publicIngress !== 'gateway' : publicIngress === 'gateway';
}

export function invalidatePublicMcpConfig(): void {
  cached = undefined;
}

/** D-10: the three Funnel mounts that publish the public surfaces on port 8443. */
export function publicMcpFunnelCommands(port = triggerDashboardPort()): string[] {
  return PUBLIC_MCP_MOUNTS.map(
    (mount) => `tailscale funnel --bg --https=${PUBLIC_MCP_FUNNEL_PORT} --set-path=${mount} http://127.0.0.1:${port}${mount}`,
  );
}

export function publicMcpFunnelOffCommands(): string[] {
  return PUBLIC_MCP_MOUNTS.map((mount) => `tailscale funnel --https=${PUBLIC_MCP_FUNNEL_PORT} --set-path=${mount} off`);
}
