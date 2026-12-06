import { describe, expect, it } from 'vitest';
import { bindHostAcceptsAddress, resolveDashboardBindHost } from '../dashboard-bind-host.js';

describe('resolveDashboardBindHost', () => {
  it('defaults to 0.0.0.0 when nothing is set', () => {
    expect(resolveDashboardBindHost({})).toBe('0.0.0.0');
  });

  it('defaults to 127.0.0.1 for the desktop app', () => {
    expect(resolveDashboardBindHost({ OVERDECK_MODE: 'desktop' })).toBe('127.0.0.1');
  });

  it('HOST overrides the desktop default', () => {
    expect(resolveDashboardBindHost({ OVERDECK_MODE: 'desktop', HOST: '0.0.0.0' })).toBe(
      '0.0.0.0',
    );
  });

  it('HOST overrides the non-desktop default', () => {
    expect(resolveDashboardBindHost({ HOST: '127.0.0.1' })).toBe('127.0.0.1');
  });

  it('an empty HOST counts as unset for the desktop app', () => {
    expect(resolveDashboardBindHost({ OVERDECK_MODE: 'desktop', HOST: '' })).toBe('127.0.0.1');
  });

  it('a blank HOST counts as unset', () => {
    expect(resolveDashboardBindHost({ HOST: '  ' })).toBe('0.0.0.0');
  });
});

describe('bindHostAcceptsAddress', () => {
  it('a wildcard IPv4 bind accepts any address', () => {
    expect(bindHostAcceptsAddress('0.0.0.0', '192.168.1.5')).toBe(true);
  });

  it('the dual-stack wildcard accepts any address', () => {
    expect(bindHostAcceptsAddress('::', '100.101.1.2')).toBe(true);
  });

  it('a specific bind accepts its own address', () => {
    expect(bindHostAcceptsAddress('192.168.1.5', '192.168.1.5')).toBe(true);
  });

  it('loopback does not accept another address', () => {
    expect(bindHostAcceptsAddress('127.0.0.1', '192.168.1.5')).toBe(false);
  });

  it('localhost does not accept another address', () => {
    expect(bindHostAcceptsAddress('localhost', '192.168.1.5')).toBe(false);
  });
});
