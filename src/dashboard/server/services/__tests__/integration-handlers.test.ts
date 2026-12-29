import { describe, expect, it } from 'vitest';
import { NO_MODEL } from '../approval-gate.js';
import { IntegrationHandlerRegistry, type IntegrationHandler } from '../integration-handlers.js';

function handler(provider: IntegrationHandler['provider'] = 'linear'): IntegrationHandler {
  return {
    provider,
    handle: async () => ({ kind: 'done' }),
    door: { written: async () => NO_MODEL, tell: async () => undefined, current: async () => 'same', approved: async () => ({ ok: true }) },
  };
}

describe('IntegrationHandlerRegistry', () => {
  it('returns null for a provider with no handler', () => {
    expect(new IntegrationHandlerRegistry().get('linear')).toBeNull();
  });

  it('returns the registered handler', () => {
    const registry = new IntegrationHandlerRegistry();
    const linear = handler();
    registry.register(linear);
    expect(registry.get('linear')).toBe(linear);
    expect(registry.get('slack')).toBeNull();
  });

  it('refuses a second handler for the same provider', () => {
    const registry = new IntegrationHandlerRegistry();
    const first = handler();
    registry.register(first);
    expect(() => registry.register(handler())).toThrow(/already registered/);
    expect(registry.get('linear')).toBe(first);
  });

  it('unregisters with the returned function', () => {
    const registry = new IntegrationHandlerRegistry();
    const unregister = registry.register(handler());
    unregister();
    expect(registry.get('linear')).toBeNull();
    const again = handler();
    registry.register(again);
    unregister();
    expect(registry.get('linear')).toBe(again);
  });
});
