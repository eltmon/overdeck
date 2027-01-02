/** PAN-8467 WI-2: the routes that a trial refuses, and the sign-ins that it does not start. */
import { rmSync } from 'node:fs';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TRIAL_CANNOT_SHOW, TRIAL_SIGNED_IN_ALREADY } from '../../../../lib/trial/shared-things.js';
import { makeTrial } from '../../../../lib/trial/__tests__/trial-fixture.js';
import { openSetupTerminal, SETUP_TERMINALS, signInCommandOf } from '../../services/setup-terminals.js';
import { trialSignInRefusal } from '../../services/trial-sign-in.js';
import { trialGuardLayer } from '../trial-guard.js';

let trial: ReturnType<typeof makeTrial>;
beforeEach(() => {
  trial = makeTrial();
  for (const [name, value] of Object.entries(trial.env)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(trial.root, { recursive: true, force: true });
});
const leaveTrial = () => vi.stubEnv('OVERDECK_TRIAL', '');

async function call(method: string, path: string): Promise<{ status: number; body: unknown }> {
  const ran = Effect.succeed(HttpServerResponse.jsonUnsafe({ ran: true }));
  const app = Layer.mergeAll(trialGuardLayer, HttpRouter.add('*', '/*', ran));
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method }));
  const response = HttpServerResponse.toWeb(await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  ))));
  return { status: response.status, body: await response.json() };
}

describe('the routes that act on the computer', () => {
  it.each([
    ['POST', '/api/shutdown'],
    ['POST', '/api/shutdown/force-all'],
    ['POST', '/api/shutdown/force-stop'],
    ['POST', '/api/tts/start'],
    ['POST', '/api/tts/speak'],
    ['PUT', '/api/tts/control'],
    ['DELETE', '/api/tts/voices'],
    ['POST', '/api/versions/self/update'],
    ['POST', '/api/update/install'],
    ['POST', '/api/cloister/start'],
    ['POST', '/api/dev/rebuild'],
    ['POST', '/api/system/restart-dashboard'],
    ['POST', '/api/tailscale/serve'],
    ['POST', '/api/resources/actions/preview'],
    ['POST', '/api/resources/actions/execute'],
    ['POST', '/api/prereqs/file-watchers'],
    ['POST', '/api/knowledge-viewer/install'],
    ['POST', '/API/Shutdown?now=1'],
  ])('%s %s is refused in a trial only', async (method, path) => {
    expect(await call(method, path)).toEqual({ status: 409, body: { error: TRIAL_CANNOT_SHOW, code: 'trial' } });
    leaveTrial();
    expect(await call(method, path)).toEqual({ status: 200, body: { ran: true } });
  });

  it.each([
    ['GET', '/api/tts/health'],
    ['GET', '/api/shutdown/preview'],
    ['POST', '/api/system/sync'],
    ['POST', '/api/cloister/stop'],
    ['POST', '/api/conversations'],
  ])('%s %s runs', async (method, path) => {
    expect((await call(method, path)).status).toBe(200);
  });
});

describe('a sign-in in a trial', () => {
  const PLATFORMS = ['linux', 'darwin', 'win32'] as const;
  const cases = SETUP_TERMINALS.filter((id) => id !== 'bubblewrap' && id !== 'file-watchers').flatMap((id) => PLATFORMS.map((platform) => [id, platform] as const));
  const setUp = (platform: NodeJS.Platform, signedIn: boolean) => {
    const open = vi.fn(async () => ({ sessionName: 'reauth-1', cookie: 'c' }));
    const refusal: typeof trialSignInRefusal = (program, path, deps) => trialSignInRefusal(program, path, { ...deps, isSignedIn: async () => signedIn });
    return { open, deps: { resolve: async (binary: string) => `/opt/${binary}`, headless: () => false, platform, open, refusal } };
  };

  it.each(cases)('%s on %s', async (id, platform) => {
    const shared = id === 'agy' || id === 'gh' || (id === 'claude' && platform === 'darwin');
    for (const signedIn of [true, false]) {
      const { open, deps } = setUp(platform, signedIn);
      const answer = await openSetupTerminal(id, deps);
      if (shared) {
        expect(answer).toEqual({ error: signedIn ? TRIAL_SIGNED_IN_ALREADY : TRIAL_CANNOT_SHOW, inTrial: true });
        expect(open).not.toHaveBeenCalled();
      } else {
        expect(answer).toEqual({ sessionName: 'reauth-1', cookie: 'c' });
      }
    }
  });

  it('without a window goes through the same door', async () => {
    const { deps } = setUp('linux', true);
    expect(await signInCommandOf('agy', { headless: false }, deps)).toEqual({ error: TRIAL_SIGNED_IN_ALREADY, inTrial: true });
    expect(await signInCommandOf('codex', { headless: false }, deps)).toHaveProperty('command');
    leaveTrial();
    expect(await signInCommandOf('agy', { headless: false }, deps)).toHaveProperty('command');
  });

  it('does not change the system', async () => {
    const { open, deps } = setUp('linux', false);
    const bubblewrapCommand = async () => 'sudo apt install bubblewrap';
    expect(await openSetupTerminal('bubblewrap', { ...deps, bubblewrapCommand })).toEqual({ error: TRIAL_CANNOT_SHOW, inTrial: true });
    const watchLimitCommand = async () => 'sudo /bin/sh -c true';
    expect(await openSetupTerminal('file-watchers', { ...deps, watchLimitCommand })).toEqual({ error: TRIAL_CANNOT_SHOW, inTrial: true });
    expect(open).not.toHaveBeenCalled();
  });

  it('says only the second sentence when the program cannot be asked', async () => {
    expect(await trialSignInRefusal('agy', '/opt/agy', { isSignedIn: async () => { throw new Error('no such file'); } })).toBe(TRIAL_CANNOT_SHOW);
  });
});
