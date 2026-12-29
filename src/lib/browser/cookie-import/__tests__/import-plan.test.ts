import { describe, expect, it } from 'vitest';

import type { ImportedCookie } from '../cookie-database.js';
import { cookieIdentity, planImport } from '../import-plan.js';

// PAN-6045 §5.7: which cookies an import writes, and in what shape.

const NOW = 1_800_000_000;
const value = (n: number) => ['fixture', 'value', String(n)].join('-');

const cookie = (input: Partial<ImportedCookie> & { readonly host: string; readonly name: string }): ImportedCookie => {
  const { host, ...rest } = input;
  const bare = host.replace(/^\./, '');
  return {
    url: `https://${bare}/`,
    value: value(rest.name.length),
    domain: host.startsWith('.') ? host : undefined,
    path: '/',
    secure: true,
    httpOnly: false,
    expirationDate: NOW + 3600,
    sameSite: 'lax',
    ...rest,
  };
};

const read = (cookies: ImportedCookie[], undecryptableHosts: string[] = []) => ({
  cookies,
  undecryptable: undecryptableHosts.length,
  undecryptableHosts,
});

describe('planImport', () => {
  it('never writes google.com or its subdomains, but writes youtube.com and notgoogle.com', () => {
    const plan = planImport(
      read([
        cookie({ host: 'accounts.google.com', name: 'a' }),
        cookie({ host: '.google.com', name: 'b' }),
        cookie({ host: '.youtube.com', name: 'c' }),
        cookie({ host: 'notgoogle.com', name: 'd' }),
      ]),
      NOW,
    );
    expect(plan.skippedGoogle).toBe(2);
    expect(plan.writes.map((write) => write.domain)).toEqual(['youtube.com', 'notgoogle.com']);
    expect(plan.skippedDomains).toEqual(['accounts.google.com', 'google.com']);
  });

  it('writes a host-only cookie by url with no domain, and a __Host- cookie read with a domain as host-only at /', () => {
    const plan = planImport(
      read([
        cookie({ host: 'app.example.com', name: 'host', path: '/a/' }),
        cookie({ host: '.example.com', name: '__Host-sid', path: '/x' }),
        cookie({ host: '.example.com', name: 'wide', path: '/b', sameSite: 'no_restriction', httpOnly: true }),
      ]),
      NOW,
    );
    const [hostOnly, hostPrefixed, wide] = plan.writes;
    expect(hostOnly?.cookie).toEqual({
      name: 'host',
      value: value(4),
      url: 'https://app.example.com/a//',
      httpOnly: false,
      secure: true,
      sameSite: 'Lax',
      expires: NOW + 3600,
    });
    expect(hostOnly?.cookie).not.toHaveProperty('domain');
    expect(hostOnly?.identity).toBe(cookieIdentity({ name: 'host', domain: 'app.example.com', path: '/a/' }));
    expect(hostPrefixed?.cookie).toMatchObject({ name: '__Host-sid', url: 'https://example.com/' });
    expect(hostPrefixed?.cookie).not.toHaveProperty('domain');
    expect(hostPrefixed?.identity).toBe(cookieIdentity({ name: '__Host-sid', domain: 'example.com', path: '/' }));
    expect(wide?.cookie).toMatchObject({ domain: '.example.com', path: '/b', sameSite: 'None', httpOnly: true });
    expect(wide?.identity).toBe(cookieIdentity({ name: 'wide', domain: '.example.com', path: '/b' }));
  });

  it('writes a host-only path as the directory of its url (RFC 6265 drops the last slash), and omits expires and sameSite when unset', () => {
    const plan = planImport(
      read([cookie({ host: 'a.test', name: 's', path: '/app', expirationDate: undefined, sameSite: 'unspecified', secure: false, url: 'http://a.test/app' })]),
      NOW,
    );
    expect(plan.writes[0]?.cookie).toEqual({ name: 's', value: value(1), url: 'http://a.test/app/', httpOnly: false, secure: false });
    expect(plan.writes[0]?.identity).toBe(cookieIdentity({ name: 's', domain: 'a.test', path: '/app' }));
  });

  it('counts an expired cookie, an insecure __Host- cookie and an insecure SameSite=None cookie as invalid', () => {
    const base = read([cookie({ host: 'ok.test', name: 'ok' })]);
    expect(planImport(base, NOW).skippedInvalid).toBe(0);
    const plan = planImport(
      read([
        cookie({ host: 'ok.test', name: 'ok' }),
        cookie({ host: 'old.test', name: 'old', expirationDate: NOW - 1 }),
        cookie({ host: 'h.test', name: '__Host-x', secure: false }),
        cookie({ host: 'n.test', name: 'none', sameSite: 'no_restriction', secure: false }),
        cookie({ host: 's.test', name: '__Secure-y', secure: false }),
      ]),
      NOW,
    );
    expect(plan.writes).toHaveLength(1);
    expect(plan.skippedInvalid).toBe(4);
  });

  it('adds the reader\'s undecryptable rows to skippedInvalid', () => {
    const plan = planImport(read([cookie({ host: 'ok.test', name: 'ok' })], ['locked.test', 'locked.test']), NOW);
    expect(plan.skippedInvalid).toBe(2);
    expect(plan.skippedDomains).toEqual(['locked.test']);
  });

  it('orders domains by cookie count and lists Google first in at most 20 skipped domains', () => {
    const cookies = [
      cookie({ host: 'one.test', name: 'a' }),
      cookie({ host: 'three.test', name: 'a' }),
      cookie({ host: 'three.test', name: 'b' }),
      cookie({ host: 'three.test', name: 'c' }),
      cookie({ host: 'two.test', name: 'a' }),
      cookie({ host: 'two.test', name: 'b' }),
      cookie({ host: 'mail.google.com', name: 'g' }),
      ...Array.from({ length: 25 }, (_, index) => cookie({ host: `bad${index}.test`, name: 'x', expirationDate: 1 })),
    ];
    const plan = planImport(read(cookies), NOW);
    expect(plan.domains).toEqual(['three.test', 'two.test', 'one.test']);
    expect(plan.skippedDomains).toHaveLength(20);
    expect(plan.skippedDomains[0]).toBe('mail.google.com');
  });

  it('keeps a partition key on the write and in its identity', () => {
    const plan = planImport(read([cookie({ host: 'embed.test', name: 'p', partitionKey: 'https://example.com' })]), NOW);
    expect(plan.writes[0]?.cookie).toMatchObject({ partitionKey: 'https://example.com' });
    expect(plan.writes[0]?.identity).toBe(cookieIdentity({ name: 'p', domain: 'embed.test', path: '/', partitionKey: 'https://example.com' }));
  });
});
