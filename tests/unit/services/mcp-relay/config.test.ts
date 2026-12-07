import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GATEWAY_ACCOUNT_URL, LETS_ENCRYPT_DIRECTORY_URL, loadRelayConfig } from '../../../../services/mcp-relay/src/config.ts';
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

describe('gateway (PAN-6243)', () => {
  function gatewayEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    return {
      MCP_RELAY_TICKET_KEY: validKey(),
      MCP_GATEWAY_HOSTNAME: 'mcp.overdeck.ai',
      MCP_GATEWAY_KEY: validKey(),
      MCP_GATEWAY_SECRET: validKey(),
      ...overrides,
    };
  }

  function problemsOf(env: Record<string, string | undefined>): readonly string[] {
    const result = loadRelayConfig(env);
    if (result.ok) throw new Error('expected problems');
    return result.problems;
  }

  it('is off without MCP_GATEWAY_HOSTNAME even when other gateway variables are invalid', () => {
    const result = loadRelayConfig({
      MCP_RELAY_TICKET_KEY: validKey(),
      MCP_GATEWAY_KEY: 'not-a-key',
      MCP_GATEWAY_SECRET: 'short',
      MCP_GATEWAY_ACCOUNT_URL: 'http://plain.example/path',
      MCP_GATEWAY_REVIEW_LOGIN: '{',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.gateway).toBeNull();
  });

  it('parses a valid full set', () => {
    const key = validKey();
    const secret = validKey();
    const reviewLogin = { username: 'reviewer', passwordSha256: 'a'.repeat(64), userId: 'review-user', email: 'review@example.test', extra: 1 };
    const result = loadRelayConfig(
      gatewayEnv({
        MCP_GATEWAY_KEY: key,
        MCP_GATEWAY_SECRET: ` ${secret} `,
        MCP_GATEWAY_ACCOUNT_URL: 'https://account.example.test/',
        MCP_GATEWAY_OPENAI_CHALLENGE: 'challenge-value',
        MCP_GATEWAY_REVIEW_LOGIN: JSON.stringify(reviewLogin),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.gateway).toEqual({
      hostname: 'mcp.overdeck.ai',
      key: new Uint8Array(Buffer.from(key, 'base64')),
      secret,
      accountUrl: 'https://account.example.test',
      openaiChallenge: 'challenge-value',
      reviewLogin: { username: 'reviewer', passwordSha256: 'a'.repeat(64), userId: 'review-user', email: 'review@example.test' },
    });
  });

  it('defaults the account URL and leaves the optional values null', () => {
    const result = loadRelayConfig(gatewayEnv());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.gateway).toMatchObject({ accountUrl: DEFAULT_GATEWAY_ACCOUNT_URL, openaiChallenge: null, reviewLogin: null });
  });

  it('reads the review login with the default account URL', () => {
    const reviewLogin = { username: 'reviewer', passwordSha256: 'b'.repeat(64), userId: 'review-user', email: 'review@example.test' };
    const result = loadRelayConfig(gatewayEnv({ MCP_GATEWAY_REVIEW_LOGIN: JSON.stringify(reviewLogin) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.gateway).toMatchObject({ hostname: 'mcp.overdeck.ai', accountUrl: 'https://account.overdeck.ai', reviewLogin });
  });

  it.each([
    ['MCP_GATEWAY_HOSTNAME', 'Mcp.Overdeck.AI', 'MCP_GATEWAY_HOSTNAME must be a lowercase DNS name other than the control host and the per-machine names'],
    ['MCP_GATEWAY_HOSTNAME', 'localhost', 'MCP_GATEWAY_HOSTNAME must be a lowercase DNS name other than the control host and the per-machine names'],
    ['MCP_GATEWAY_HOSTNAME', 'mcp-relay.overdeck.ai', 'MCP_GATEWAY_HOSTNAME must be a lowercase DNS name other than the control host and the per-machine names'],
    ['MCP_GATEWAY_HOSTNAME', 'abcdefghijk2.mcp.overdeck.ai', 'MCP_GATEWAY_HOSTNAME must be a lowercase DNS name other than the control host and the per-machine names'],
    ['MCP_GATEWAY_KEY', 'c2hvcnQta2V5LXZhbHVl', 'MCP_GATEWAY_KEY must be 32 random bytes in standard base64'],
    ['MCP_GATEWAY_KEY', undefined, 'MCP_GATEWAY_KEY must be 32 random bytes in standard base64'],
    ['MCP_GATEWAY_SECRET', 'c2VjcmV0LXRvby1zaG9ydA==', 'MCP_GATEWAY_SECRET must be 32 random bytes in standard base64'],
    ['MCP_GATEWAY_ACCOUNT_URL', 'https://account.example.test/path', 'MCP_GATEWAY_ACCOUNT_URL must be an https origin such as https://account.overdeck.ai'],
    ['MCP_GATEWAY_ACCOUNT_URL', 'http://insecure-account.example.test', 'MCP_GATEWAY_ACCOUNT_URL must be an https origin such as https://account.overdeck.ai'],
    ['MCP_GATEWAY_ACCOUNT_URL', 'https://account.example.test/?q=secretquery', 'MCP_GATEWAY_ACCOUNT_URL must be an https origin such as https://account.overdeck.ai'],
    ['MCP_GATEWAY_OPENAI_CHALLENGE', 'has spaces-in-it', 'MCP_GATEWAY_OPENAI_CHALLENGE must be 1 to 512 visible ASCII characters'],
    ['MCP_GATEWAY_OPENAI_CHALLENGE', 'x'.repeat(513), 'MCP_GATEWAY_OPENAI_CHALLENGE must be 1 to 512 visible ASCII characters'],
    ['MCP_GATEWAY_REVIEW_LOGIN', '{"username":"reviewer"}', 'MCP_GATEWAY_REVIEW_LOGIN must be JSON with username, passwordSha256 (64 lowercase hex), userId and email'],
    [
      'MCP_GATEWAY_REVIEW_LOGIN',
      JSON.stringify({ username: 'reviewer', passwordSha256: 'A'.repeat(64), userId: 'u', email: 'r@example.test' }),
      'MCP_GATEWAY_REVIEW_LOGIN must be JSON with username, passwordSha256 (64 lowercase hex), userId and email',
    ],
    ['MCP_GATEWAY_REVIEW_LOGIN', 'not-json-reviewlogin', 'MCP_GATEWAY_REVIEW_LOGIN must be JSON with username, passwordSha256 (64 lowercase hex), userId and email'],
  ])('refuses %s=%s with exactly its problem and without echoing the value', (name, value, problem) => {
    const problems = problemsOf(gatewayEnv({ [name]: value }));
    expect(problems).toEqual([problem]);
    if (value !== undefined) {
      for (const line of problems) expect(line).not.toContain(value);
    }
  });
});
