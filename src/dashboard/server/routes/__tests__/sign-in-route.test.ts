/** PAN-8317 WI-3: the two doors of a sign-in without a window, with the real guard and the real service. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SignInState } from '@overdeck/contracts';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8317-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'sign-in-internal');
vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'sign-in-session');

const host = vi.hoisted(() => ({ headless: false, missing: false, inTrial: false, commands: [] as string[], screens: new Map<string, string>() }));
vi.mock('../../../../lib/harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/harness-binary.js')>()),
  resolveExecutable: async (binary: string) => (host.missing ? null : `/opt/${binary}`),
}));
vi.mock('../../../../lib/terminal-backends/dashboard-terminal.js', () => ({
  openDashboardTerminal: async ({ name, command }: { name: string; command: string }) => { host.commands.push(command); host.screens.set(name, 'Sign-in started.\n'); },
  readDashboardTerminal: async (name: string) => host.screens.get(name) ?? null,
  interruptDashboardTerminal: async (name: string) => { host.screens.set(name, 'Sign-in started.\nSign-in ended (130).\n'); },
  closeDashboardTerminal: async (name: string) => host.screens.delete(name),
  listDashboardTerminals: async () => [...host.screens.keys()],
  dashboardTerminalExists: async (name: string) => host.screens.has(name),
}));
vi.mock('../../../../lib/trial/identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/trial/identity.js')>()),
  isTrialProcess: () => host.inTrial,
}));
vi.mock('node:dns/promises', () => ({ lookup: async () => ({ address: '127.0.0.1', family: 4 }) }));
vi.mock('../codex-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-auth.js')>()),
  isHeadlessAuthHost: () => host.headless,
}));

const { _setAgentIsolationEnabledForTests } = await import('../../../../lib/agent-isolation/config.js');
const { _setManagedTraefikIdentityForTests } = await import('../../managed-traefik-identity.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { createAccessToken } = await import('../../../../lib/access-tokens.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const kept = await import('../../../../lib/overdeck/kept-start.js');
const { setStartWait } = await import('../../../../lib/overdeck/start-wait-registry.js');
const { sharedSignIns } = await import('../../services/setup-sign-in.js');
const { consumeReauthTerminalToken } = await import('../codex-auth.js');
const { signInRouteLayer } = await import('../sign-in.js');

const JSON_TYPE = { 'content-type': 'application/json' };
const OPERATOR = { ...JSON_TYPE, [INTERNAL_TOKEN_HEADER]: 'sign-in-internal' };
/** Who asks: a person at this computer, the same through overdeck.localhost, and a person at another computer. */
const HERE = { peer: '127.0.0.1', headers: {} };
const LOCALHOST_NAME = { peer: '172.18.0.2', headers: { 'x-forwarded-for': '172.18.0.1', 'x-forwarded-host': 'overdeck.localhost' } };
const ELSEWHERE = { peer: '192.168.1.20', headers: {} };
const ELSEWHERE_BY_PROXY = { peer: '127.0.0.1', headers: { 'x-forwarded-for': '192.168.1.20' } };
let from: { peer: string; headers: Record<string, string> } = HERE;
const HELP = '/api/sign-in/claude';
const CONVERSATION = '/api/conversations/fresh/sign-in';

async function call(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = OPERATOR) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { ...headers, ...from.headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })).modify({ remoteAddress: Option.some(from.peer) });
  const response = HttpServerResponse.toWeb(await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(signInRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  ))));
  return { status: response.status, cookie: response.headers.get('set-cookie'), json: await response.json() as SignInState & { code?: string; sessionName?: string } };
}

function wait(terminal: string): void {
  kept.createKeptConversation({ name: 'fresh', tmuxSession: 'conv-fresh', cwd: TEST_HOME, harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, 'A small game', true);
  setStartWait('fresh', { state: 'needs-you', line: 'Sign in', action: { kind: 'sign-in', terminal, label: 'Sign in' } });
}

beforeEach(() => {
  _setManagedTraefikIdentityForTests({ addresses: new Set(['172.18.0.2']), gateways: new Set(['172.18.0.1']) });
  _setAgentIsolationEnabledForTests(false);
  from = HERE;
  getOverdeckDatabase().exec('DELETE FROM conversation_scheduled_messages; DELETE FROM conversations;');
  Object.assign(host, { headless: false, missing: false, inTrial: false, commands: [] });
});
afterEach(async () => {
  await sharedSignIns().stopAll();
  setStartWait('fresh', null);
  expect(host.screens.size).toBe(0);
});
afterAll(() => {
  _setManagedTraefikIdentityForTests(undefined);
  _setAgentIsolationEnabledForTests(null);
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('the way of a sign-in', () => {
  const ways = async () => Promise.all(['claude', 'codex', 'agy'].map(async (program) => (await call('GET', `/api/sign-in/${program}`)).json));

  it.each([['localhost', HERE], ['overdeck.localhost', LOCALHOST_NAME]])('opens the browser of a person at this computer, on %s', async (_, caller) => {
    from = caller;
    expect(await ways()).toEqual([{ way: 'browser', run: null }, { way: 'browser', run: null }, { way: 'browser', run: null }]);
  });

  it.each([
    ['the server has no screen', true, HERE],
    ['the person is at another computer', false, ELSEWHERE],
    ['a proxy here brings a person from another computer', false, ELSEWHERE_BY_PROXY],
  ])('shows a code or a window when %s', async (_, headless, caller) => {
    host.headless = headless;
    from = caller;
    expect((await ways()).map(({ way }) => way)).toEqual(['window', 'code', 'window']);
    await call('POST', '/api/sign-in/codex', { do: 'open' });
    expect(host.commands).toEqual([expect.stringContaining('login --device-auth')]);
  });
});

describe('Help', () => {
  it('opens, opens again and stops, and no answer but the one of the window has a cookie', async () => {
    const opened = await call('POST', HELP, { do: 'open' });
    expect(opened).toMatchObject({ status: 200, cookie: null, json: { way: 'browser', run: { state: 'open', page: null } } });
    expect(Object.keys(opened.json)).toEqual(['way', 'run']);
    expect(host.commands).toEqual([expect.stringContaining('auth login --claudeai')]);
    expect(await call('GET', HELP)).toMatchObject({ status: 200, cookie: null, json: { run: { state: 'open' } } });
    expect(await call('POST', HELP, { do: 'again' })).toMatchObject({ status: 200, cookie: null });
    expect(host.commands).toHaveLength(2);
    expect(await call('POST', HELP, { do: 'stop' })).toMatchObject({ status: 200, cookie: null, json: { run: null } });
  });

  it('shows the terminal of the open run, with its one-time cookie', async () => {
    await call('POST', HELP, { do: 'open' });
    const [terminal] = host.screens.keys();
    const shown = await call('POST', HELP, { do: 'window' });
    expect(shown).toMatchObject({ status: 200, json: { way: 'browser', sessionName: terminal } });
    const token = decodeURIComponent(/pan_codex_reauth=([^;]+)/.exec(shown.cookie!)![1]!).split(':')[1];
    expect(consumeReauthTerminalToken(terminal!, token)).toBe(true);
    expect(host.commands).toHaveLength(1);
  });

  it("opens today's window for the way window, and no run", async () => {
    host.headless = true;
    const shown = await call('POST', HELP, { do: 'window' });
    expect(shown).toMatchObject({ status: 200, json: { way: 'window', run: null, sessionName: expect.stringMatching(/^reauth-(?!hidden)/) } });
    expect(shown.cookie).toContain('pan_codex_reauth=');
    host.screens.clear();
  });

  it('refuses another program, another body and a missing program', async () => {
    expect((await call('GET', '/api/sign-in/gh')).status).toBe(404);
    expect((await call('POST', '/api/sign-in/gh', { do: 'open' })).status).toBe(404);
    for (const body of [{}, { do: 'rm' }, 'no json', 'null']) expect((await call('POST', HELP, body)).status).toBe(400);
    host.missing = true;
    for (const action of ['open', 'again']) {
      const refused = await call('POST', HELP, { do: action });
      expect(refused).toMatchObject({ status: 409, json: { code: 'not-installed' } });
      expect(JSON.stringify(refused.json)).not.toMatch(/claude|\/opt/);
    }
    expect(host.commands).toEqual([]);
  });

  it('gives the words of a trial for a sign-in of the computer, and runs nothing (PAN-8467)', async () => {
    host.inTrial = true;
    for (const action of ['open', 'again', 'window']) {
      expect(await call('POST', '/api/sign-in/agy', { do: action })).toMatchObject({
        status: 409, json: { code: 'trial', error: 'A trial cannot show this step here.' },
      });
    }
    expect(host.commands).toEqual([]);
  });

  it('answers nobody without a credential', async () => {
    expect([(await call('GET', HELP, undefined, JSON_TYPE)).status, (await call('POST', HELP, { do: 'open' }, JSON_TYPE)).status]).toEqual([401, 401]);
  });
});

describe('a waiting conversation', () => {
  it('signs in with the program that it waits for', async () => {
    wait('codex');
    expect(await call('POST', CONVERSATION, { do: 'open' })).toMatchObject({ status: 200, json: { way: 'browser', run: { state: 'open' } } });
    expect(host.commands).toEqual([expect.stringMatching(/codex'.* login/)]);
    expect((await call('GET', '/api/sign-in/codex')).json.run?.state).toBe('open');
  });

  it('refuses one that waits for something else, and an unknown one', async () => {
    expect((await call('GET', CONVERSATION)).status).toBe(404);
    wait('grok');
    for (const method of ['GET', 'POST'] as const) {
      expect(await call(method, CONVERSATION, method === 'POST' ? { do: 'open' } : undefined)).toMatchObject({ status: 409, json: { code: 'not-waiting' } });
    }
  });

  it('opens a window only for the operator', async () => {
    wait('claude');
    const { token } = await createAccessToken({ name: 'tablet', kind: 'token', scopes: ['operate'] });
    const headers = { ...JSON_TYPE, authorization: `Bearer ${token}` };
    expect((await call('POST', CONVERSATION, { do: 'open' }, headers)).status).toBe(200);
    expect(await call('POST', CONVERSATION, { do: 'window' }, headers)).toMatchObject({ status: 403, cookie: null });
    expect((await call('POST', CONVERSATION, { do: 'window' })).status).toBe(200);
  });
});
