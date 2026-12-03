// PAN-5491 (PAN-5058 S-B, D-17): relay configuration from the environment.
// Every problem names the variable and the rule, never the supplied value, so
// a misconfigured MCP_RELAY_TICKET_KEY cannot leak into a deploy log (NFR-8).

import { decodeRelayTicketKey } from '../../../packages/contracts/src/mcp-relay.ts';

export const LETS_ENCRYPT_DIRECTORY_URL = 'https://acme-v02.api.letsencrypt.org/directory';

export interface RelayConfig {
  readonly listenHost: string;
  readonly listenPort: number;
  readonly proxyProtocol: 'v2' | 'off';
  readonly dataDir: string;
  readonly acmeDirectoryUrl: string;
  readonly acmeEmail: string | null;
  readonly ticketKey: Uint8Array;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: RelayConfig }
  | { readonly ok: false; readonly problems: readonly string[] };

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export function loadRelayConfig(env: Readonly<Record<string, string | undefined>>): ConfigResult {
  const problems: string[] = [];

  const listenHost = nonEmpty(env.MCP_RELAY_LISTEN_HOST) ?? '0.0.0.0';

  let listenPort = 8443;
  const portText = nonEmpty(env.MCP_RELAY_LISTEN_PORT);
  if (portText !== undefined) {
    const parsed = /^\d+$/.test(portText) ? Number(portText) : Number.NaN;
    // 0 asks the OS for a free port (tests and local runs).
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535) listenPort = parsed;
    else problems.push('MCP_RELAY_LISTEN_PORT must be an integer from 0 to 65535');
  }

  let proxyProtocol: 'v2' | 'off' = 'v2';
  const proxyText = nonEmpty(env.MCP_RELAY_PROXY_PROTOCOL);
  if (proxyText !== undefined) {
    if (proxyText === 'v2' || proxyText === 'off') proxyProtocol = proxyText;
    else problems.push('MCP_RELAY_PROXY_PROTOCOL must be v2 or off');
  }

  const dataDir = nonEmpty(env.MCP_RELAY_DATA_DIR) ?? '/data';

  let acmeDirectoryUrl = LETS_ENCRYPT_DIRECTORY_URL;
  const directoryText = nonEmpty(env.MCP_RELAY_ACME_DIRECTORY);
  if (directoryText !== undefined) {
    if (isHttpsUrl(directoryText)) acmeDirectoryUrl = directoryText;
    else problems.push('MCP_RELAY_ACME_DIRECTORY must be an https: URL');
  }

  let acmeEmail: string | null = null;
  const emailText = nonEmpty(env.MCP_RELAY_ACME_EMAIL);
  if (emailText !== undefined) {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailText)) acmeEmail = emailText;
    else problems.push('MCP_RELAY_ACME_EMAIL must be an email address');
  }

  const ticketKey = decodeRelayTicketKey(env.MCP_RELAY_TICKET_KEY);
  if (ticketKey === null) problems.push('MCP_RELAY_TICKET_KEY must be 32 random bytes in standard base64');

  if (problems.length > 0 || ticketKey === null) return { ok: false, problems };
  return {
    ok: true,
    config: { listenHost, listenPort, proxyProtocol, dataDir, acmeDirectoryUrl, acmeEmail, ticketKey },
  };
}
