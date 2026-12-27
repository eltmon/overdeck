import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exchangeManifestCode } from '../../../src/lib/github-app-exchange.js';
import { resetWriteTurnsForTests } from '../../../src/lib/github-quota/write-turn.js';

const CODE = 'one-time-code-123';
const KEY = ['-----BEGIN', 'RSA PRIVATE KEY-----\nfake-key-text\n'].join(' ');
const HOOK_VALUE = 'fake-hook-value';
const ANSWER = {
  id: 4242, slug: 'overdeck-acme', pem: KEY, webhook_secret: HOOK_VALUE,
  html_url: 'https://evil.example/apps/x', owner: { login: 'acme', type: 'Organization' },
};

const respond = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const fetchOf = (...answers: Array<() => Response>) => {
  const mock = vi.fn(async () => {
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    return next();
  });
  return mock as typeof mock & typeof fetch;
};

beforeEach(() => { vi.useFakeTimers(); resetWriteTurnsForTests(); });
afterEach(() => { vi.useRealTimers(); });

describe('exchangeManifestCode', () => {
  it('returns the credentials, with a page link built from the slug', async () => {
    const fetchImpl = fetchOf(() => respond(201, ANSWER));
    expect(await exchangeManifestCode(CODE, { fetchImpl })).toEqual({
      ok: true,
      app: {
        appId: '4242', slug: 'overdeck-acme', privateKey: KEY, webhookSecret: HOOK_VALUE,
        htmlUrl: 'https://github.com/apps/overdeck-acme', owner: { login: 'acme', type: 'Organization' },
      },
    });
    expect(fetchImpl).toHaveBeenCalledWith(`https://api.github.com/app-manifests/${CODE}/conversions`, expect.objectContaining({ method: 'POST' }));
  });

  it('waits 1 s and then 3 s after two 502 answers', async () => {
    const fetchImpl = fetchOf(() => respond(502, 'bad gateway'), () => respond(502, 'bad gateway'), () => respond(201, ANSWER));
    const result = exchangeManifestCode(CODE, { fetchImpl });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(await result).toMatchObject({ ok: true });
  });

  it('stops after one request when GitHub refuses the code', async () => {
    const fetchImpl = fetchOf(() => respond(404, 'Not Found'));
    expect(await exchangeManifestCode(CODE, { fetchImpl })).toEqual({ ok: false, reason: 'refused', status: 404, slug: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'a/b', '../app', 'a b', 'a'.repeat(129)])('sends no request for the code %j', async (code) => {
    const fetchImpl = fetchOf(() => respond(201, ANSWER));
    expect(await exchangeManifestCode(code, { fetchImpl })).toEqual({ ok: false, reason: 'bad-code', status: null, slug: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['no webhook secret', { webhook_secret: undefined }, 'overdeck-acme'],
    ['an empty webhook secret', { webhook_secret: '' }, 'overdeck-acme'],
    ['no key', { pem: 'x' }, 'overdeck-acme'],
    ['an id that is not a number', { id: '4242' }, 'overdeck-acme'],
    ['a slug with markup', { slug: 'a"><b' }, null],
    ['no owner', { owner: undefined }, 'overdeck-acme'],
  ])('answers bad-answer for %s', async (_name, change, slug) => {
    const fetchImpl = fetchOf(() => respond(201, { ...ANSWER, ...change }));
    expect(await exchangeManifestCode(CODE, { fetchImpl })).toEqual({ ok: false, reason: 'bad-answer', status: 201, slug });
  });

  it('never puts the code, the key, the secret or the response text in a failure', async () => {
    const failures = [
      fetchOf(() => respond(422, `leaked text ${CODE}`)),
      fetchOf(() => respond(500, `leaked text ${CODE}`)),
      fetchOf(() => { throw new Error(`leaked text ${CODE}`); }),
      fetchOf(() => respond(201, `leaked text ${CODE}`)),
      fetchOf(() => respond(201, { ...ANSWER, id: 0, message: 'leaked text' })),
    ];
    const reasons: unknown[] = [];
    for (const fetchImpl of failures) {
      const pending = exchangeManifestCode(CODE, { fetchImpl });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.ok).toBe(false);
      for (const secret of [CODE, 'fake-key-text', HOOK_VALUE, 'leaked text']) expect(JSON.stringify(result)).not.toContain(secret);
      reasons.push(result.ok ? null : result.reason);
    }
    expect(reasons).toEqual(['refused', 'unreachable', 'unreachable', 'bad-answer', 'bad-answer']);
  });
});
