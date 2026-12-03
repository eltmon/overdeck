import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { LETS_ENCRYPT_DIRECTORY_URL, loadRelayConfig } from '../../../../services/mcp-relay/src/config.ts';
import { jsonLineLog } from '../../../../services/mcp-relay/src/log.ts';

function validKey(): string {
  return randomBytes(32).toString('base64');
}

describe('loadRelayConfig (PAN-5491 W-2)', () => {
  it('refuses an empty environment and names MCP_RELAY_TICKET_KEY', () => {
    const result = loadRelayConfig({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((p) => p.includes('MCP_RELAY_TICKET_KEY'))).toBe(true);
  });

  it('applies the defaults when only the ticket key is set', () => {
    const result = loadRelayConfig({ MCP_RELAY_TICKET_KEY: validKey() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toMatchObject({
      listenHost: '0.0.0.0',
      listenPort: 8443,
      proxyProtocol: 'v2',
      dataDir: '/data',
      acmeDirectoryUrl: LETS_ENCRYPT_DIRECTORY_URL,
      acmeEmail: null,
    });
    expect(result.config.acmeDirectoryUrl).toBe('https://acme-v02.api.letsencrypt.org/directory');
    expect(result.config.ticketKey).toHaveLength(32);
  });

  it('reads every override', () => {
    const result = loadRelayConfig({
      MCP_RELAY_TICKET_KEY: validKey(),
      MCP_RELAY_LISTEN_HOST: '127.0.0.1',
      MCP_RELAY_LISTEN_PORT: '9443',
      MCP_RELAY_PROXY_PROTOCOL: 'off',
      MCP_RELAY_DATA_DIR: '/var/relay',
      MCP_RELAY_ACME_DIRECTORY: 'https://acme-staging-v02.api.letsencrypt.org/directory',
      MCP_RELAY_ACME_EMAIL: 'ops@example.com',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toMatchObject({
      listenHost: '127.0.0.1',
      listenPort: 9443,
      proxyProtocol: 'off',
      dataDir: '/var/relay',
      acmeDirectoryUrl: 'https://acme-staging-v02.api.letsencrypt.org/directory',
      acmeEmail: 'ops@example.com',
    });
  });

  it('gives one problem naming MCP_RELAY_PROXY_PROTOCOL for v1', () => {
    const result = loadRelayConfig({ MCP_RELAY_TICKET_KEY: validKey(), MCP_RELAY_PROXY_PROTOCOL: 'v1' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain('MCP_RELAY_PROXY_PROTOCOL');
  });

  it('accepts port 0, which picks a free port', () => {
    const result = loadRelayConfig({ MCP_RELAY_TICKET_KEY: validKey(), MCP_RELAY_LISTEN_PORT: '0' });
    expect(result.ok && result.config.listenPort).toBe(0);
  });

  it('gives one problem naming MCP_RELAY_LISTEN_PORT for 70000', () => {
    const result = loadRelayConfig({ MCP_RELAY_TICKET_KEY: validKey(), MCP_RELAY_LISTEN_PORT: '70000' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain('MCP_RELAY_LISTEN_PORT');
  });

  it('refuses an ACME email that is not an address', () => {
    for (const email of ['@', 'a@', '@example.com', 'ops@example', 'two words@example.com']) {
      const result = loadRelayConfig({ MCP_RELAY_TICKET_KEY: validKey(), MCP_RELAY_ACME_EMAIL: email });
      expect(result.ok, email).toBe(false);
    }
  });

  it('collects every problem and never echoes the supplied values', () => {
    const badKey = randomBytes(16).toString('base64');
    const result = loadRelayConfig({
      MCP_RELAY_TICKET_KEY: badKey,
      MCP_RELAY_LISTEN_PORT: 'abc',
      MCP_RELAY_ACME_DIRECTORY: 'http://insecure.example/directory',
      MCP_RELAY_ACME_EMAIL: 'not-an-email',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(4);
    for (const problem of result.problems) {
      expect(problem).not.toContain(badKey);
      expect(problem).not.toContain('insecure.example');
      expect(problem).not.toContain('not-an-email');
    }
  });
});

describe('jsonLineLog (PAN-5491 W-2)', () => {
  it('emits one parseable line with ts and event', () => {
    const lines: string[] = [];
    const log = jsonLineLog((line) => lines.push(line), () => Date.UTC(2026, 11, 3, 8, 0, 0));
    log('listening', { port: 8443 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(JSON.parse(lines[0]!)).toEqual({ ts: '2026-12-03T08:00:00.000Z', event: 'listening', port: 8443 });
  });
});
