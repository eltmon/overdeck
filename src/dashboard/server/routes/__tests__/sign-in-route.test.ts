/** PAN-8317 WI-3: the two doors of a sign-in without a window, with the real guard and the real service. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SignInState } from '@overdeck/contracts';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccessTokenScope } from '../../../../lib/access-token-records.js';
import { eventually } from '../../../../../tests/helpers/eventually.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8317-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'sign-in-internal');
vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'sign-in-session');

const host = vi.hoisted(() => ({ headless: false, missing: false, inTrial: false, commands: [] as string[], typed: [] as string[], channel: null as unknown, screens: new Map<string, string>() }));
vi.mock('../../../../lib/harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/harness-binary.js')>()),
  resolveExecutable: async (binary: string) => (host.missing ? null : `/opt/${binary}`),
}));
vi.mock('../../../../lib/terminal-backends/dashboard-terminal.js', () => ({
  openDashboardTerminal: async ({ name, command }: { name: string; command: string }) => { host.commands.push(command); host.screens.set(name, 'Sign-in started.\n'); },
  readDashboardTerminal: async (name: string) => host.screens.get(name) ?? null,
  interruptDashboardTerminal: async (name: string) => { host.screens.set(name, 'Sign-in started.\nSign-in ended (130).\n'); },
  typeSecretIntoDashboardTerminal: async (_name: string, secret: string) => { host.typed.push(secret); },
  closeDashboardTerminal: async (name: string) => host.screens.delete(name),
  listDashboardTerminals: async () => [...host.screens.keys()],
  dashboardTerminalExists: async (name: string) => host.screens.has(name),
}));
vi.mock('../../../../lib/trial/identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/trial/identity.js')>()),
  isTrialProcess: () => host.inTrial,
}));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: () => host.channel,
}));
vi.mock('node:dns/promises', () => ({ lookup: async () => ({ address: '127.0.0.1', family: 4 }) }));
vi.mock('../codex-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codex-auth.js')>()),
  isHeadlessAuthHost: () => host.headless,
}));

const { _setAgentIsolationEnabledForTests } = await import('../../../../lib/agent-isolation/config.js');
const { _setManagedTraefikIdentityForTests } = await import('../../managed-traefik-identity.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { createAccessToken, MACHINE_TOKEN_SCOPES } = await import('../../../../lib/access-tokens.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../../lib/mcp/agent-token.js');
const { LINK_ACTOR_HEADER } = await import('../../../../lib/anywhere/link-actor.js');
const { DASHBOARD_CSRF_HEADER, DASHBOARD_DEVICE_COOKIE, DASHBOARD_SESSION_COOKIE, dashboardCsrfToken } = await import('../dashboard-auth.js');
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
  Object.assign(host, { headless: false, missing: false, inTrial: false, commands: [], typed: [], channel: null });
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
  ])('shows a code, or a field for one, when %s', async (_, headless, caller) => {
    host.headless = headless;
    from = caller;
    expect((await ways()).map(({ way }) => way)).toEqual(['paste', 'code', 'paste']);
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

  it("opens today's window when no run is open", async () => {
    host.headless = true;
    const shown = await call('POST', HELP, { do: 'window' });
    expect(shown).toMatchObject({ status: 200, json: { way: 'paste', run: null, sessionName: expect.stringMatching(/^reauth-(?!hidden)/) } });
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

describe('the code from the page', () => {
  const CODE = 'made-up-code-7f3a#state-91';
  const PRINTS = 'Sign-in started.\nhttps://claude.ai/oauth/authorize?z=1\nPaste code here if prompted >\n';
  const SESSION = { ...JSON_TYPE, cookie: `${DASHBOARD_SESSION_COOKIE}=sign-in-session`, [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() };
  const bearer = (token: string) => ({ ...JSON_TYPE, authorization: `Bearer ${token}` });
  const deviceOf = async (scopes: AccessTokenScope[]) =>
    ({ ...JSON_TYPE, cookie: `${DASHBOARD_DEVICE_COOKIE}=${(await createAccessToken({ name: 'tablet', kind: 'device', scopes })).token}`, [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() });

  /** Opens the run as the operator, until it wants a code. */
  async function wantsCode(): Promise<void> {
    await call('POST', HELP, { do: 'again' });
    host.screens.set([...host.screens.keys()].at(-1)!, PRINTS);
    await eventually(async () => expect((await call('GET', HELP)).json.run?.page).toEqual({ address: 'https://claude.ai/oauth/authorize?z=1', code: null }));
  }

  beforeEach(() => {
    host.headless = true;
    wait('claude');
  });

  it.each([['a browser session', async () => SESSION], ['a paired device', () => deviceOf(['admin', 'operate'])]])('of %s reaches the program from both addresses', async (_, headersOf) => {
    const headers = await headersOf();
    for (const path of [HELP, CONVERSATION]) {
      await wantsCode();
      const sent = await call('POST', path, { do: 'code', code: ` ${CODE}\n` }, headers);
      expect(sent).toMatchObject({ status: 200, cookie: null, json: { way: 'paste', run: { page: null, codeSent: true } } });
      expect(JSON.stringify(sent.json)).not.toContain('made-up');
      expect(host.typed.splice(0)).toEqual([CODE]);
    }
  });

  it('of anybody else is refused, also without agent isolation', async () => {
    await wantsCode();
    const agent = bearer((await createAccessToken({ name: 'agent', kind: 'token', scopes: [...AGENT_TOKEN_SCOPES.conversation], agentId: 'conv-other', agentKind: 'conversation', role: 'conversation' })).token);
    expect(AGENT_TOKEN_SCOPES.conversation).toContain('operate');
    const admin = bearer((await createAccessToken({ name: 'script', kind: 'token', scopes: ['admin', 'operate'] })).token);
    const senders: [string, Record<string, string>][] = [[CONVERSATION, agent], [CONVERSATION, admin], [HELP, admin], [CONVERSATION, OPERATOR], [HELP, OPERATOR]];
    for (const [path, headers] of senders) {
      expect(await call('POST', path, { do: 'code', code: CODE }, headers)).toMatchObject({ status: 403, json: { code: 'person-only' } });
    }
    const machineKey = 'b2'.repeat(32);
    const machine = await createAccessToken({ name: 'laptop', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'), machineKey, environmentId: '22222222-2222-4222-8222-222222222222', access: 'operator' });
    host.channel = { mode: 'link', remoteKeyHex: machineKey };
    expect(await call('POST', CONVERSATION, { do: 'code', code: CODE }, { ...bearer(machine.token), [LINK_ACTOR_HEADER]: 'operator', [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() })).toMatchObject({ status: 403, json: { code: 'person-only' } });
    host.channel = null;
    expect(host.typed).toEqual([]);
    expect((await call('GET', HELP)).json.run?.codeSent).toBe(false);
  });

  it('with another form is refused, and the program gets nothing', async () => {
    await wantsCode();
    for (const code of ['two words', 'two\nlines', 'esc\x1b[A', 'ctrl\x03c', '', '  ', 'x'.repeat(2049), 42, undefined]) {
      for (const path of [HELP, CONVERSATION]) {
        const refused = await call('POST', path, { do: 'code', code }, SESSION);
        expect(refused).toMatchObject({ status: 400, json: { code: 'not-a-code' } });
        expect(Object.keys(refused.json)).toEqual(['error', 'code']);
      }
    }
    expect(host.typed).toEqual([]);
    expect(await call('POST', HELP, { do: 'code', code: 'x'.repeat(2048) }, SESSION)).toMatchObject({ status: 200 });
  });

  it('is refused when no program waits for one', async () => {
    expect(await call('POST', HELP, { do: 'code', code: CODE }, SESSION)).toMatchObject({ status: 409, json: { code: 'no-code-wanted' } });
    expect(host.typed).toEqual([]);
  });
});
