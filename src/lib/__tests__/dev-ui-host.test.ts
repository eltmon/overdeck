import { describe, expect, it } from 'vitest';

import { devUiProbeHost, resolveDevUiHost } from '../dev-ui-host.js';

describe('resolveDevUiHost (PAN-6231)', () => {
  it('binds loopback on a plain host', () => {
    expect(resolveDevUiHost({}, false)).toBe('127.0.0.1');
    expect(resolveDevUiHost({ TRAEFIK_ENABLED: 'false' }, false)).toBe('127.0.0.1');
  });

  it('binds all interfaces inside a container', () => {
    expect(resolveDevUiHost({}, true)).toBe('0.0.0.0');
  });

  it('binds all interfaces on a host with Traefik enabled, so the Traefik container reaches it', () => {
    expect(resolveDevUiHost({ TRAEFIK_ENABLED: 'true' }, false)).toBe('0.0.0.0');
  });

  it('uses OVERDECK_DEV_UI_HOST as given, in every mode', () => {
    expect(resolveDevUiHost({ OVERDECK_DEV_UI_HOST: '192.168.1.20' }, false)).toBe('192.168.1.20');
    expect(resolveDevUiHost({ OVERDECK_DEV_UI_HOST: '127.0.0.1', TRAEFIK_ENABLED: 'true' }, true)).toBe('127.0.0.1');
    expect(resolveDevUiHost({ OVERDECK_DEV_UI_HOST: ' :: ' }, false)).toBe('::');
  });

  it('treats an empty OVERDECK_DEV_UI_HOST as unset', () => {
    expect(resolveDevUiHost({ OVERDECK_DEV_UI_HOST: '' }, false)).toBe('127.0.0.1');
    expect(resolveDevUiHost({ OVERDECK_DEV_UI_HOST: '  ' }, true)).toBe('0.0.0.0');
  });
});

describe('devUiProbeHost (PAN-6231)', () => {
  it('probes loopback for a loopback or wildcard bind', () => {
    expect(devUiProbeHost('127.0.0.1')).toBe('127.0.0.1');
    expect(devUiProbeHost('0.0.0.0')).toBe('127.0.0.1');
    expect(devUiProbeHost('::')).toBe('127.0.0.1');
  });

  it('probes the bound address itself for any other bind', () => {
    expect(devUiProbeHost('192.168.1.20')).toBe('192.168.1.20');
    expect(devUiProbeHost('localhost')).toBe('localhost');
    expect(devUiProbeHost('::1')).toBe('[::1]');
  });
});
