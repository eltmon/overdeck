import { describe, expect, it } from 'vitest';

import { isLoopbackDestination, matchesProxyBypassRules, normalizeProxyBypassRules } from '../proxy-bypass-rules.js';

// PAN-6047 WI-11: Chromium and NO_PROXY bypass rules (port of Orca's matcher).

const target = (host: string, port = 443) => ({ host, port });

describe('matchesProxyBypassRules', () => {
  it('reads NO_PROXY domains with their subdomains and Chromium rules exactly', () => {
    const rules = normalizeProxyBypassRules('.internal,example.com');
    expect(matchesProxyBypassRules(target('db.internal'), rules, 'no-proxy')).toBe(true);
    expect(matchesProxyBypassRules(target('internal'), rules, 'no-proxy')).toBe(true);
    expect(matchesProxyBypassRules(target('api.example.com'), rules, 'no-proxy')).toBe(true);
    expect(matchesProxyBypassRules(target('api.example.com'), rules, 'chromium')).toBe(false);
    expect(matchesProxyBypassRules(target('example.org'), rules, 'no-proxy')).toBe(false);
  });

  it('bypasses loopback implicitly unless <-loopback> subtracts it, and reads CIDR, ports and <local>', () => {
    expect(matchesProxyBypassRules(target('localhost'), '', 'chromium')).toBe(true);
    expect(matchesProxyBypassRules(target('127.0.0.1'), '<-loopback>', 'chromium')).toBe(false);
    expect(matchesProxyBypassRules(target('10.1.2.3'), '10.0.0.0/8', 'chromium')).toBe(true);
    expect(matchesProxyBypassRules(target('build', 8080), '<local>', 'chromium')).toBe(true);
    expect(matchesProxyBypassRules(target('x.test', 8080), 'x.test:8080', 'chromium')).toBe(true);
    expect(matchesProxyBypassRules(target('x.test', 443), 'x.test:8080', 'chromium')).toBe(false);
  });

  it('names loopback destinations', () => {
    expect(isLoopbackDestination('localhost')).toBe(true);
    expect(isLoopbackDestination('web.preview.localhost')).toBe(true);
    expect(isLoopbackDestination('[::1]')).toBe(true);
    expect(isLoopbackDestination('127.0.0.2')).toBe(true);
    expect(isLoopbackDestination('10.0.0.1')).toBe(false);
  });
});
