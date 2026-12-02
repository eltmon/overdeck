// PAN-5455: open sign-up — the SIGNUP_MODE switch, admission, refusal pages and open-mode copy.
import { describe, expect, it } from 'vitest';
import { parseConfig, parseSignupMode } from '../../../../services/account/src/env.ts';
import { makeEnv } from './helpers/harness.ts';

describe('SIGNUP_MODE (PAN-5455)', () => {
  it('fails closed to invite and keeps an unknown raw value for the admin warning (D-3)', () => {
    expect(parseSignupMode(undefined)).toEqual({ mode: 'invite', unknown: null });
    expect(parseSignupMode('')).toEqual({ mode: 'invite', unknown: null });
    expect(parseSignupMode('invite')).toEqual({ mode: 'invite', unknown: null });
    expect(parseSignupMode(' Open ')).toEqual({ mode: 'open', unknown: null });
    expect(parseSignupMode('opne')).toEqual({ mode: 'invite', unknown: 'opne' });
  });

  it('an unknown value never makes the service unconfigured', () => {
    const result = parseConfig(makeEnv({ SIGNUP_MODE: 'opne' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.signupMode).toBe('invite');
    expect(result.config.signupModeUnknown).toBe('opne');
  });

  it('unset SIGNUP_MODE parses as invite', () => {
    const result = parseConfig(makeEnv());
    expect(result.ok && result.config.signupMode).toBe('invite');
    expect(result.ok && result.config.signupModeUnknown).toBeNull();
  });
});
