import { describe, expect, it } from 'vitest';

import { mergeConfigs } from '../merge.js';
import { defaultMcpConfig, mergeMcpConfig, type McpYamlConfig } from '../mcp-config.js';

function merged(...layers: unknown[]) {
  const result = defaultMcpConfig();
  for (const layer of layers) mergeMcpConfig(result, layer as { mcp?: McpYamlConfig } | null);
  return result;
}

const RELAY_OFF = { enabled: false, hostname: null, shared: false, sharedAutoApprove: null };

describe('config-yaml mcp block (PAN-4932)', () => {
  it('defaults to agents on and public off', () => {
    expect(defaultMcpConfig()).toEqual({ agents: true, public: { enabled: false, relay: RELAY_OFF } });
    expect(merged(null, {})).toEqual({ agents: true, public: { enabled: false, relay: RELAY_OFF } });
  });

  it('turns agent injection off', () => {
    expect(merged({ mcp: { agents: false } }).agents).toBe(false);
  });

  it('ignores a non-boolean agents value and keeps the earlier value', () => {
    expect(merged({ mcp: { agents: 'no' } }).agents).toBe(true);
    expect(merged({ mcp: { agents: false } }, { mcp: { agents: 'yes' } }).agents).toBe(false);
  });

  it('keeps the defaults for a null or array block without throwing', () => {
    expect(() => merged({ mcp: null }, { mcp: [] }, { mcp: 'on' })).not.toThrow();
    expect(merged({ mcp: null })).toEqual(defaultMcpConfig());
    expect(merged({ mcp: [] })).toEqual(defaultMcpConfig());
  });

  it('sets public.enabled only from a boolean in a mapping', () => {
    expect(merged({ mcp: { public: { enabled: true } } }).public.enabled).toBe(true);
    expect(merged({ mcp: { public: { enabled: 'true' } } }).public.enabled).toBe(false);
    expect(merged({ mcp: { public: true } }).public.enabled).toBe(false);
  });

  it('lets a later layer override an earlier one', () => {
    expect(merged({ mcp: { agents: false } }, { mcp: { agents: true } }).agents).toBe(true);
    expect(merged({ mcp: { public: { enabled: true } } }, { mcp: { public: { enabled: false } } }).public.enabled).toBe(false);
  });

  it('flows through mergeConfigs', () => {
    expect(mergeConfigs(null).config.mcp).toEqual({ agents: true, public: { enabled: false, relay: RELAY_OFF } });
    expect(mergeConfigs({ mcp: { agents: false } }).config.mcp.agents).toBe(false);
  });

  describe('public.relay (PAN-5492 W-1)', () => {
    it('lowercases a valid relay hostname and copies a boolean enabled', () => {
      const result = merged({ mcp: { public: { relay: { enabled: true, hostname: 'ABCDEFGHIJK2.mcp.overdeck.ai' } } } });
      expect(result.public.relay).toEqual({ ...RELAY_OFF, enabled: true, hostname: 'abcdefghijk2.mcp.overdeck.ai' });
    });

    it.each(['evil.example', 'abcdefghijk2.mcp.overdeck.ai.evil.example', 'mcp-relay.overdeck.ai', 42, true])(
      'reads an invalid hostname %j as null',
      (hostname) => {
        expect(merged({ mcp: { public: { relay: { hostname } } } }).public.relay.hostname).toBeNull();
      },
    );

    it('keeps an earlier hostname over a later invalid one and clears it on null', () => {
      const valid = { mcp: { public: { relay: { hostname: 'abcdefghijk2.mcp.overdeck.ai' } } } };
      expect(merged(valid, { mcp: { public: { relay: { hostname: 'evil.example' } } } }).public.relay.hostname).toBe(
        'abcdefghijk2.mcp.overdeck.ai',
      );
      expect(merged(valid, { mcp: { public: { relay: { hostname: null } } } }).public.relay.hostname).toBeNull();
    });

    it('ignores a non-boolean enabled and a non-mapping relay block', () => {
      expect(merged({ mcp: { public: { relay: { enabled: 'yes' } } } }).public.relay.enabled).toBe(false);
      expect(merged({ mcp: { public: { relay: true } } }).public.relay).toEqual(RELAY_OFF);
    });
  });

  describe('public.relay.shared and shared_auto_approve (PAN-6240)', () => {
    it('defaults shared to false and sharedAutoApprove to null', () => {
      expect(defaultMcpConfig().public.relay.shared).toBe(false);
      expect(defaultMcpConfig().public.relay.sharedAutoApprove).toBeNull();
    });

    it('copies a boolean shared and ignores any other value', () => {
      expect(merged({ mcp: { public: { relay: { shared: true } } } }).public.relay.shared).toBe(true);
      expect(merged({ mcp: { public: { relay: { shared: 'yes' } } } }).public.relay.shared).toBe(false);
      expect(merged({ mcp: { public: { relay: { shared: true } } } }, { mcp: { public: { relay: { shared: 1 } } } }).public.relay.shared).toBe(
        true,
      );
    });

    it.each(['read', 'message', 'operate'] as const)('keeps shared_auto_approve %s', (level) => {
      expect(merged({ mcp: { public: { relay: { shared_auto_approve: level } } } }).public.relay.sharedAutoApprove).toBe(level);
    });

    it.each(['approve', 'admin', 'READ', true, 1, null])('normalizes shared_auto_approve %j to null', (level) => {
      const earlier = { mcp: { public: { relay: { shared_auto_approve: 'read' } } } };
      expect(merged(earlier, { mcp: { public: { relay: { shared_auto_approve: level } } } }).public.relay.sharedAutoApprove).toBeNull();
    });
  });
});
