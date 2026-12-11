import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createOsSeal, type OsSealDeps } from '../os-seal.js';
import { createReauth } from '../reauth.js';
import { BrowserPasswordsError, make, platformOf, type BrowserPasswordsDeps } from '../service.js';
import { createPasswordVaults } from '../vaults.js';

// PAN-6046 (PRD WI-12): the BrowserPasswords service maps store and re-auth failures to their HTTP
// answers. No real key store or verifier is touched.

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-6046-service-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function service(options: { seal?: Partial<OsSealDeps>; verifier?: 'present' | 'absent'; code?: number } = {}) {
  const seal = createOsSeal({
    platform: 'linux',
    passwordsDir: dir,
    homeTag: 't',
    machine: 'box-7',
    keyProvider: () => Buffer.alloc(32, 2),
    ...options.seal,
  });
  const deps: BrowserPasswordsDeps = {
    vaults: createPasswordVaults({ passwordsDir: join(dir, 'passwords'), seal, machine: 'box-7' }),
    reauth: createReauth({
      platform: 'linux',
      username: () => 'ada',
      exists: async () => options.verifier !== 'absent',
      readProcStatus: async () => null,
      run: async () => ({ code: options.code ?? 7, stdout: '' }),
      now: () => Date.now(),
    }),
    platform: 'linux',
    machine: 'box-7',
    profileExists: async () => true,
  };
  return make(deps);
}

const failure = async <A>(effect: Effect.Effect<A, BrowserPasswordsError>) => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) throw new Error('expected a failure');
  const error = (exit.cause.reasons[0] as { error?: BrowserPasswordsError }).error!;
  return { status: error.status, code: error.code, extra: error.extra };
};

describe('BrowserPasswords service', () => {
  it('answers 409 passwords_unavailable with the reason when no key store is reachable, but still reports status', async () => {
    const passwords = service({
      seal: { keyProvider: undefined, platform: 'linux', linux: { env: {}, uid: 1, exists: async () => false } },
    });
    expect(await failure(passwords.list('default'))).toEqual({
      status: 409,
      code: 'passwords_unavailable',
      extra: { reason: 'noKeyStore' },
    });
    const status = await Effect.runPromise(passwords.status);
    expect(status.availability).toMatchObject({ available: false, reason: 'noKeyStore' });
    expect(status.availability.available === false && status.availability.message).toContain('box-7');
  });

  it('locks re-auth after five wrong passwords with 429 and retryAfterSeconds', async () => {
    const passwords = service({ code: 7 });
    for (let i = 0; i < 5; i += 1) {
      expect((await failure(passwords.reauth('root', { password: 'x', purpose: 'reveal' }))).code).toBe('reauth_wrong');
    }
    expect(await failure(passwords.reauth('root', { password: 'x', purpose: 'reveal' }))).toEqual({
      status: 429,
      code: 'reauth_locked',
      extra: { retryAfterSeconds: 60 },
    });
  });

  it('refuses reveal with 409 reauth_unavailable when the server has no verifier', async () => {
    const passwords = service({ verifier: 'absent' });
    expect(await failure(passwords.reveal('default', 'e1', 'root'))).toMatchObject({
      status: 409,
      code: 'reauth_unavailable',
    });
    expect(await failure(passwords.reauth('root', { password: 'x', purpose: 'reveal' }))).toMatchObject({
      status: 409,
      code: 'reauth_unavailable',
    });
  });

  it('answers 503 reauth_failed when the verifier fails and 400 invalid_site for a bad site', async () => {
    const passwords = service({ code: 9 });
    expect(await failure(passwords.reauth('root', { password: 'x', purpose: 'reveal' }))).toMatchObject({
      status: 503,
      code: 'reauth_failed',
    });
    expect(
      await failure(passwords.add('default', { site: 'ftp://a.test', username: 'u', password: 'p', note: '' })),
    ).toMatchObject({
      status: 400,
      code: 'invalid_site',
    });
  });

  it('maps the platform', () => {
    expect(platformOf('linux')).toBe('linux');
    expect(platformOf('freebsd')).toBe('other');
  });
});
