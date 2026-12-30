/**
 * PAN-7803: effect 4.0.0-beta.73 had two published flaws, and lint rules kept us away from both. Effect 4.2.2
 * repairs them, so these tests took the place of the rules (PAN-4551): they fail if a flaw comes back.
 */
import { Result } from 'effect';
import { Toml } from 'effect/encoding';
import { Cookies, HttpServerResponse } from 'effect/http';
import { describe, expect, it } from 'vitest';

const INJECTED = 'x; Domain=evil.test';

describe('the flaws of effect 4.0.0-beta.73 (PAN-7803)', () => {
  it('refuses a cookie whose name, domain or path adds attributes (GHSA-chp3-j5qr-2vfr)', () => {
    for (const [name, options, reason] of [
      [INJECTED, {}, 'InvalidCookieName'],
      ['a', { domain: INJECTED }, 'InvalidCookieDomain'],
      ['a', { path: INJECTED }, 'InvalidCookiePath'],
    ] as const) {
      const cookie = Cookies.makeCookie(name, 'v', options);
      expect(Result.isFailure(cookie) && cookie.failure.reason._tag).toBe(reason);
      expect(() => HttpServerResponse.setCookieUnsafe(HttpServerResponse.empty(), name, 'v', options)).toThrow(reason);
    }
    expect(Result.isSuccess(Cookies.makeCookie('a', 'v', { domain: 'good.test', path: '/' }))).toBe(true);
  });

  it('reads TOML without writing to Object.prototype (GHSA-h895-cgqg-jf52)', () => {
    for (const text of ['[__proto__]\npolluted = true\n', '__proto__.polluted = true\n', '[a.__proto__]\npolluted = true\n', '[[constructor.prototype]]\npolluted = true\n']) {
      Toml.parse(text);
      expect(({} as Record<string, unknown>).polluted, text).toBeUndefined();
    }
    expect(Toml.parse('a = 1\n')).toEqual(Result.succeed({ a: 1 }));
  });
});
