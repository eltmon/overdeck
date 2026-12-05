import { describe, expect, it } from 'vitest';
import { accessGate, resolveUsageAccess } from '../access.js';

// PAN-6055 WI-5: usage access (D-4).

describe('usage access', () => {
  const none = { access: {} };

  it('asks before running a local read Overdeck does not launch', () => {
    expect(resolveUsageAccess('copilot', none)).toBe('ask');
    expect(accessGate('copilot', none)).toBe('needs_consent');
  });

  it('runs a provider Overdeck launches without asking', () => {
    expect(accessGate('zai', none)).toBe('run');
    expect(accessGate('kimi', none)).toBe('run');
  });

  it('runs a typed-key provider under ask, since typing the key is the consent', () => {
    expect(resolveUsageAccess('deepseek', none)).toBe('ask');
    expect(accessGate('deepseek', none)).toBe('run');
  });

  it('honours a stored denied or allowed', () => {
    expect(accessGate('kimi', { access: { kimi: 'denied' } })).toBe('denied');
    expect(accessGate('copilot', { access: { copilot: 'allowed' } })).toBe('run');
    expect(accessGate('deepseek', { access: { deepseek: 'denied' } })).toBe('denied');
  });
});
