/**
 * PAN-5838 WI-3: Sprites token resolution (D-6): env, then the stored 0600
 * file, then a mint from the Fly login; one shared mint per rejection; a 60 s
 * cooldown after a failed mint; no token value in any message.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FlyTokenSource } from '../fly-token.js';

const fly = vi.hoisted(() => ({ storedLogin: undefined as string | undefined }));
vi.mock('../fly-token.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fly-token.js')>();
  return { ...actual, readStoredFlyTokenSync: () => fly.storedLogin };
});

type Mod = typeof import('../sprites-token.js');
let mod: Mod;
let home: string;
const originalHome = process.env.OVERDECK_HOME;

const FLY_TOKEN = 'fly-login-token-value-0123456789';
const MINTED = 'sprite-minted-token-value-abcdef';

interface MintCall { url: string; authorization: string; body: unknown }

function mintFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: MintCall[] = [];
  const queue = [...responses];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ url: String(url), authorization: headers.authorization, body: JSON.parse(String(init?.body)) });
    const next = queue.shift() ?? { status: 500, body: { message: 'no more responses' } };
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  });
  return { fetch: fn as unknown as typeof fetch, calls, fn };
}

function staticFly(token = FLY_TOKEN, refreshed: string | null = null) {
  const refresh = vi.fn(async () => refreshed);
  const source: FlyTokenSource = { origin: 'flyctl', current: async () => token, refresh };
  return { source, refresh };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-5838-sprite-token-'));
  process.env.OVERDECK_HOME = home;
  fly.storedLogin = undefined;
  vi.resetModules();
  mod = await import('../sprites-token.js');
  mod._resetSpriteTokenStateForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('resolveSpriteTokenSource (PAN-5838 D-6)', () => {
  it('uses the env token first, makes no request, and never refreshes it', async () => {
    const m = mintFetch([]);
    const { source: flySource } = staticFly();
    const source = await mod.resolveSpriteTokenSource(undefined, {
      env: { SPRITE_TOKEN: 'env-sprite-token' },
      fetch: m.fetch,
      flyTokenSource: () => flySource,
    });
    expect(source.origin).toBe('env');
    expect(await source.current()).toBe('env-sprite-token');
    expect(await source.refresh!('env-sprite-token')).toBeNull();
    expect(m.fn).not.toHaveBeenCalled();
  });

  it('reads the env variable named by remote.sprites.api_token_env', async () => {
    const source = await mod.resolveSpriteTokenSource(
      { enabled: true, sprites: { api_token_env: 'MY_SPRITES' } },
      { env: { MY_SPRITES: 'custom-env-token', SPRITE_TOKEN: 'ignored' }, fetch: mintFetch([]).fetch, flyTokenSource: () => null },
    );
    expect(await source.current()).toBe('custom-env-token');
  });

  it('uses the stored token for the same org when the env is unset, and ignores one saved for another org', async () => {
    await mod.saveSpriteToken('stored-sprite-token', 'personal');
    const m = mintFetch([{ status: 201, body: { token: MINTED } }]);
    const { source: flySource } = staticFly();

    const stored = await mod.resolveSpriteTokenSource(undefined, { env: {}, fetch: m.fetch, flyTokenSource: () => flySource });
    expect(stored.origin).toBe('stored');
    expect(await stored.current()).toBe('stored-sprite-token');
    expect(m.fn).not.toHaveBeenCalled();

    const other = await mod.resolveSpriteTokenSource(
      { enabled: true, sprites: { org: 'acme' } },
      { env: {}, fetch: m.fetch, flyTokenSource: () => flySource },
    );
    expect(other.origin).toBe('minted');
    expect(m.calls[0]!.url).toBe('https://api.sprites.dev/v1/organizations/acme/tokens');
  });

  it('mints from the Fly login with a FlyV1 header and saves the token 0600', async () => {
    const m = mintFetch([{ status: 201, body: { token: MINTED } }]);
    const { source: flySource } = staticFly(`FlyV1 ${FLY_TOKEN}`);

    const source = await mod.resolveSpriteTokenSource(
      { enabled: true, sprites: { api_url: 'https://sprites.example.test/' } },
      { env: {}, fetch: m.fetch, flyTokenSource: () => flySource },
    );

    expect(source.origin).toBe('minted');
    expect(await source.current()).toBe(MINTED);
    expect(m.calls).toEqual([
      {
        url: 'https://sprites.example.test/v1/organizations/personal/tokens',
        authorization: `FlyV1 ${FLY_TOKEN}`,
        body: { description: 'overdeck' },
      },
    ]);
    const path = join(home, 'sprite-token.json');
    expect(mod.spriteTokenPath()).toBe(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ v: 1, token: MINTED, org: 'personal' });
  });

  it('refreshes a rejected Fly login once and retries the mint with the new Fly token', async () => {
    const m = mintFetch([
      { status: 401, body: { error: 'unauthorized' } },
      { status: 201, body: { token: MINTED } },
    ]);
    const { source: flySource, refresh } = staticFly(FLY_TOKEN, 'fly-refreshed-token');

    const source = await mod.resolveSpriteTokenSource(undefined, { env: {}, fetch: m.fetch, flyTokenSource: () => flySource });

    expect(await source.current()).toBe(MINTED);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(FLY_TOKEN);
    expect(m.calls.map((c) => c.authorization)).toEqual([`FlyV1 ${FLY_TOKEN}`, 'FlyV1 fly-refreshed-token']);
  });

  it('fails no-sprite-token with the fix text when there is no token source at all', async () => {
    const m = mintFetch([]);
    const error = await mod.resolveSpriteTokenSource(undefined, { env: {}, fetch: m.fetch, flyTokenSource: () => null }).catch((e) => e);
    expect(error).toBeInstanceOf(mod.SpriteTokenError);
    expect(error.code).toBe('no-sprite-token');
    expect(error.message).toContain(mod.SPRITE_TOKEN_FIX);
    expect(m.fn).not.toHaveBeenCalled();
  });

  it('passes on the API error code of a failed mint without the Fly token', async () => {
    const m = mintFetch([
      { status: 403, body: { code: 'billing_past_due', message: `Your organization has unpaid charges (${FLY_TOKEN})` } },
      { status: 403, body: { code: 'billing_past_due', message: 'Your organization has unpaid charges' } },
    ]);
    const { source: flySource } = staticFly(FLY_TOKEN, null);
    const error = await mod.resolveSpriteTokenSource(undefined, { env: {}, fetch: m.fetch, flyTokenSource: () => flySource }).catch((e) => e);
    expect(error.code).toBe('no-sprite-token');
    expect(error.message).toContain('HTTP 403 (billing_past_due: Your organization has unpaid charges');
    expect(error.message).not.toContain(FLY_TOKEN);
    expect(m.fn).toHaveBeenCalledTimes(1);
  });
});

describe('refresh of a stored or minted token', () => {
  it('shares one mint between concurrent refreshes of a rejected stored token', async () => {
    await mod.saveSpriteToken('stored-sprite-token', 'personal');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const m = mintFetch([{ status: 201, body: { token: MINTED } }]);
    const gatedFetch = (async (...args: Parameters<typeof fetch>) => { await gate; return m.fetch(...args); }) as typeof fetch;
    const { source: flySource } = staticFly();

    const source = await mod.resolveSpriteTokenSource(undefined, { env: {}, fetch: gatedFetch, flyTokenSource: () => flySource });
    const refreshes = [1, 2, 3].map(() => source.refresh!('stored-sprite-token'));
    release();

    expect(await Promise.all(refreshes)).toEqual([MINTED, MINTED, MINTED]);
    expect(m.fn).toHaveBeenCalledTimes(1);
    expect(await source.current()).toBe(MINTED);
    expect(JSON.parse(await readFile(join(home, 'sprite-token.json'), 'utf8')).token).toBe(MINTED);
    // A later rejection of the old token reuses the new one without minting again.
    expect(await source.refresh!('stored-sprite-token')).toBe(MINTED);
    expect(m.fn).toHaveBeenCalledTimes(1);
  });

  it('suppresses another mint for 60 s after a failed one', async () => {
    vi.useFakeTimers();
    await mod.saveSpriteToken('stored-sprite-token', 'personal');
    const m = mintFetch([
      { status: 500, body: { message: 'boom' } },
      { status: 201, body: { token: MINTED } },
    ]);
    const { source: flySource } = staticFly();
    const source = await mod.resolveSpriteTokenSource(undefined, {
      env: {},
      fetch: m.fetch,
      flyTokenSource: () => flySource,
      now: () => Date.now(),
    });

    expect(await source.refresh!('stored-sprite-token')).toBeNull();
    expect(m.fn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(await source.refresh!('stored-sprite-token')).toBeNull();
    expect(m.fn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(await source.refresh!('stored-sprite-token')).toBe(MINTED);
    expect(m.fn).toHaveBeenCalledTimes(2);
  });
});

describe('a just-minted token rejected again (review PAN-5838 NB-1)', () => {
  it('does not mint again within 60 s, and mints once the cooldown has passed', async () => {
    vi.useFakeTimers();
    const m = mintFetch([
      { status: 201, body: { token: MINTED } },
      { status: 201, body: { token: 'second-minted-token-value' } },
    ]);
    const { source: flySource } = staticFly();
    const source = await mod.resolveSpriteTokenSource(undefined, {
      env: {},
      fetch: m.fetch,
      flyTokenSource: () => flySource,
      now: () => Date.now(),
    });
    expect(m.fn).toHaveBeenCalledTimes(1);

    expect(await source.refresh!(MINTED)).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await source.refresh!(MINTED)).toBeNull();
    expect(m.fn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(31_000);
    expect(await source.refresh!(MINTED)).toBe('second-minted-token-value');
    expect(m.fn).toHaveBeenCalledTimes(2);
  });
});

describe('hasSpriteTokenSource', () => {
  it('is true for an env token, a token file for the org, or a Fly login, and false otherwise', async () => {
    expect(mod.hasSpriteTokenSource(undefined, {})).toBe(false);
    expect(mod.hasSpriteTokenSource(undefined, { SPRITE_TOKEN: 'x' })).toBe(true);
    expect(mod.hasSpriteTokenSource(undefined, { FLY_API_TOKEN: 'x' })).toBe(true);

    await writeFile(join(home, 'sprite-token.json'), JSON.stringify({ v: 1, token: 't', org: 'acme', savedAt: 'now' }));
    expect(mod.hasSpriteTokenSource(undefined, {})).toBe(false);
    expect(mod.hasSpriteTokenSource({ enabled: true, sprites: { org: 'acme' } }, {})).toBe(true);

    fly.storedLogin = 'stored-fly-login';
    expect(mod.hasSpriteTokenSource(undefined, {})).toBe(true);
  });
});
