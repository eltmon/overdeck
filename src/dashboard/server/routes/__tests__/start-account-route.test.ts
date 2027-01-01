/** PAN-8316 WI-3: `GET /api/waiting-start` and `POST /api/start-account` with the real store and the real guard. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartAccountChoice } from '@overdeck/contracts';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8316-route-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'start-account-internal');
vi.stubEnv('OVERDECK_DASHBOARD_SESSION_TOKEN', 'start-account-session');

const mocks = vi.hoisted(() => ({ blocked: [] as string[], installed: false, emitOnly: vi.fn(), accountChosen: vi.fn(async () => {}), write: { fails: false, meanwhile: () => {} } }));
vi.mock('../../services/setup-installs.js', async () => {
  const { SETUP_INSTALL_TARGETS } = await import('../../../../lib/setup-installer.js');
  return { sharedSetupInstaller: () => ({ report: () => ({
    targets: Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, { block: mocks.blocked.includes(target) ? 'unsupported-platform' : null }])),
  }) }) };
});
vi.mock('../../services/setup-sign-in.js', () => ({ sharedSignIns: () => ({ accountChosen: mocks.accountChosen }) }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: mocks.emitOnly }) }));
vi.mock('../../../../lib/coding-agent-readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/coding-agent-readiness.js')>()),
  checkCodingAgents: async ({ only }: { only: string[] }) => ({ agents: only.map((harness) => ({ harness, installed: mocks.installed, signIn: 'unchecked' })) }),
}));
vi.mock('../../../../lib/plan-usage/config-write.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../lib/plan-usage/config-write.js')>();
  return { ...original, writeConfigTextAtomic: async (path: string, text: string) => {
    if (mocks.write.fails) throw new Error(`EACCES: permission denied, open '${path}'`);
    mocks.write.meanwhile();
    return original.writeConfigTextAtomic(path, text);
  } };
});

const { clearConfigCache } = await import('../../../../lib/config-yaml.js');
const { INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const { getSetting } = await import('../../../../lib/overdeck/control-settings.js');
const { getConversationByName } = await import('../../../../lib/overdeck/conversations.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const kept = await import('../../../../lib/overdeck/kept-start.js');
const { PROVIDERS } = await import('../../../../lib/providers.js');
const { DASHBOARD_SESSION_COOKIE } = await import('../dashboard-auth.js');
const { setPageStatusWake } = await import('../../services/page-status-wake.js');
const { startAccountRouteLayer } = await import('../start-account.js');

const JSON_TYPE = { 'content-type': 'application/json' };
const INTERNAL = { ...JSON_TYPE, [INTERNAL_TOKEN_HEADER]: 'start-account-internal' };
const CONFIG = '# mine\nmodels:\n  default_conversation_model: claude-opus-5-5 # a comment\ndashboard:\n  port: 4010\n';
const CONFIG_PATH = join(TEST_HOME, 'config.yaml');
const configText = () => readFileSync(CONFIG_PATH, 'utf8');
const wake = vi.fn();
const woken = vi.fn();
kept.onKeptStartWake(woken);

async function call(method: 'GET' | 'POST', body?: unknown, headers: Record<string, string> = INTERNAL) {
  const url = `http://localhost${method === 'GET' ? '/api/waiting-start' : '/api/start-account'}`;
  const request = HttpServerRequest.fromWeb(new Request(url, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(startAccountRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const web = HttpServerResponse.toWeb(response);
  return { status: web.status, json: await web.json() as StartAccountChoice & { error?: string; code?: string } };
}

const NAME = 'fresh';
const row = () => getConversationByName(NAME);
const seed = () => kept.createKeptConversation({ name: NAME, tmuxSession: `conv-${NAME}`, cwd: TEST_HOME, harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, 'A small game', true);

beforeEach(() => {
  getOverdeckDatabase().exec('DELETE FROM conversation_scheduled_messages; DELETE FROM conversations; DELETE FROM app_settings;');
  writeFileSync(CONFIG_PATH, CONFIG);
  clearConfigCache();
  mocks.blocked = [];
  mocks.installed = false;
  mocks.write = { fails: false, meanwhile: () => {} };
  for (const mock of [wake, woken, mocks.emitOnly, mocks.accountChosen]) mock.mockClear();
  setPageStatusWake(wake);
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const nothingWritten = (before: unknown) => {
  expect(configText()).toBe(CONFIG);
  expect(row()).toEqual(before);
  expect(getSetting('start.account')).toBeNull();
  expect(wake).not.toHaveBeenCalled();
  expect(woken).not.toHaveBeenCalled();
  expect(mocks.accountChosen).not.toHaveBeenCalled();
};

describe('POST /api/start-account', () => {
  it('moves the message, stores the default and tells the driver and the pages', async () => {
    seed();
    expect((await call('GET')).json.waiting).toMatchObject({ name: NAME, text: 'A small game', canChangeAccount: true });
    const model = PROVIDERS.google.tierModels!.sonnet;
    const answer = await call('POST', { account: 'google', conversation: NAME });
    expect(answer).toMatchObject({ status: 200, json: { model, waiting: { name: NAME, text: 'A small game', account: 'google', canChangeAccount: true } } });
    expect(row()).toMatchObject({ harness: 'antigravity', model, awaitingStart: 'waiting' });
    expect(parse(configText())).toEqual({ models: { default_conversation_model: model, providers: { google: true } }, dashboard: { port: 4010 } });
    for (const kept of ['# mine', '# a comment']) expect(configText()).toContain(kept);
    expect(getSetting('start.account')).toBe('google');
    expect(wake.mock.calls).toEqual([['waitingStart']]);
    expect(woken.mock.calls).toEqual([[NAME, { retry: true, otherProgram: true }]]);
    expect(mocks.emitOnly).toHaveBeenCalledTimes(1);
    expect(mocks.accountChosen.mock.calls).toEqual([['agy', NAME]]);
  });

  it('asks again with null, and leaves the default alone', async () => {
    seed();
    kept.answerAccountQuestion(NAME, null);
    expect(await call('POST', { account: null, conversation: NAME })).toMatchObject({ status: 200, json: {
      model: 'claude-opus-5-5', waiting: { name: NAME, wait: { action: { kind: 'account' } }, canChangeAccount: true },
    } });
    expect(row()?.awaitingStart).toBe('change-account');
    expect(configText()).toBe(CONFIG);
    expect(mocks.accountChosen.mock.calls).toEqual([[null, NAME]]);
  });

  it('stores only the default without a conversation', async () => {
    expect(await call('POST', { account: 'claude' })).toEqual({ status: 200, json: { model: 'claude-opus-5-5', waiting: null } });
    expect(getSetting('start.account')).toBe('claude');
    expect(mocks.emitOnly).not.toHaveBeenCalled();
  });

  it.each(['', 'null', '{', '{}', '{"account":"other"}', '{"account":null}', '{"account":"claude","conversation":7}', '{"account":"claude","conversation":""}', '{"account":"claude","automatic":false}', '{"account":null,"automatic":true}', '{"account":"claude","conversation":"fresh","automatic":true}'])('refuses the body %j', async (body) => {
    const before = seed();
    expect((await call('POST', body)).status).toBe(400);
    nothingWritten(before);
  });

  it('makes the only account the default by itself, unless somebody saved a default model (PAN-8322)', async () => {
    expect(await call('POST', { account: 'chatgpt', automatic: true })).toMatchObject({ status: 409, json: { code: 'default-set' } });
    nothingWritten(null);

    writeFileSync(CONFIG_PATH, '# mine\n');
    clearConfigCache();
    expect((await call('POST', { account: 'chatgpt', automatic: true })).status).toBe(200);
    expect(parse(configText())).toMatchObject({ models: { default_conversation_model: PROVIDERS.openai.tierModels!.sonnet } });
    // Nobody clicked, so a sign-in to another account goes on.
    expect(mocks.accountChosen).not.toHaveBeenCalled();
  });

  it('knows no conversation of that name', async () => {
    expect((await call('POST', { account: 'claude', conversation: 'nobody' })).status).toBe(404);
    nothingWritten(null);
  });

  it('refuses an account whose program is not here and cannot be installed', async () => {
    const before = seed();
    mocks.blocked = ['codex'];
    expect(await call('POST', { account: 'chatgpt', conversation: NAME })).toMatchObject({ status: 409, json: { code: 'not-offered' } });
    nothingWritten(before);
    mocks.installed = true;
    expect((await call('POST', { account: 'chatgpt', conversation: NAME })).status).toBe(200);
  });

  it.each(['google', null])('writes nothing for %j while the message is being sent', async (account) => {
    seed();
    kept.answerAccountQuestion(NAME, null);
    kept.claimKeptMessages(NAME, kept.beginStartAttempt(NAME)!);
    const before = row();
    expect(await call('POST', { account, conversation: NAME })).toMatchObject({ status: 409, json: { code: 'being-sent' } });
    nothingWritten(before);
  });

  it('writes nothing after the conversation started', async () => {
    seed();
    kept.answerAccountQuestion(NAME, null);
    kept.finishStart(NAME, kept.beginStartAttempt(NAME)!);
    const before = row();
    expect(await call('POST', { account: 'google', conversation: NAME })).toMatchObject({ status: 409, json: { code: 'already-started' } });
    nothingWritten(before);
  });

  it('keeps the question when the default cannot be written, and names no path', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = seed();
    mocks.write.fails = true;
    const answer = await call('POST', { account: 'google', conversation: NAME });
    expect(answer).toEqual({ status: 500, json: { error: 'The account could not be stored' } });
    nothingWritten({ ...before, awaitingStart: 'change-account' });
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();

    mocks.write.fails = false;
    expect((await call('POST', { account: 'google', conversation: NAME })).status).toBe(200);
  });

  it('no start begins while the default is written', async () => {
    seed();
    kept.answerAccountQuestion(NAME, null);
    const begun = vi.fn();
    mocks.write.meanwhile = () => { begun(kept.beginStartAttempt(NAME)); };
    expect((await call('POST', { account: 'google', conversation: NAME })).status).toBe(200);
    expect(begun.mock.calls).toEqual([[null]]);
    expect(row()).toMatchObject({ harness: 'antigravity', awaitingStart: 'waiting' });
  });

  it('refuses a browser without the CSRF token', async () => {
    const before = seed();
    const browser = { ...JSON_TYPE, origin: 'http://localhost', host: 'localhost', cookie: `${DASHBOARD_SESSION_COOKIE}=start-account-session` };
    expect((await call('POST', { account: 'claude' }, browser)).status).toBe(403);
    nothingWritten(before);
  });
});
