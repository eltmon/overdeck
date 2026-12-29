import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSlackEvent } from '../../../packages/contracts/src/factory-bridge.ts';
import { runCli } from '../../../scripts/anywhere/slack-live-check-lib.mjs';
import { verifySlack } from '../../../services/connect/src/integrations/slack-routes.ts';

const CONNECT = 'https://connect.example.test';
const SECRET = 'signing-secret-for-tests';
const NOW = 1_800_000_000_000;
/** Built at run time: GitHub refuses a push that holds a token-shaped string. */
const TOKEN = ['xoxb', '1', 'leaked'].join('-');

interface Sent { url: string; init: RequestInit | undefined }
type Answer = (sent: Sent) => Promise<{ status: number; body: unknown }>;

let dir: string;
let secretFile: string;
let tokenFile: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slack-live-check-'));
  secretFile = join(dir, 'secret');
  tokenFile = join(dir, 'token');
  await writeFile(secretFile, `${SECRET}\n`);
  await writeFile(tokenFile, `${TOKEN}\n`);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function run(argv: string[], answer: Answer) {
  const sent: Sent[] = [];
  const lines: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const request = { url, init };
    sent.push(request);
    const { status, body } = await answer(request);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  const code = await runCli(argv, { fetch, now: () => NOW, print: (line: string) => lines.push(line) });
  return { code, lines, output: lines.join('\n'), sent };
}

const verify = ({ url, init }: Sent) =>
  verifySlack(new Request(url, init), new TextEncoder().encode(String(init?.body)), SECRET, NOW);

/** Answers like the deployed Worker once its three Slack secrets are set. Every body holds a token. */
const configuredWorker: Answer = async (sent) => {
  if (sent.url.endsWith('/healthz')) return { status: 200, body: { ok: true, slack: true, note: TOKEN } };
  if (sent.url.endsWith('/i/slack/install')) return { status: 400, body: `<html>${TOKEN}</html>` };
  const check = await verify(sent);
  if (check !== 'ok') return { status: 401, body: { error: check, note: TOKEN } };
  const payload = JSON.parse(String(sent.init?.body)) as { type: string; challenge?: string };
  if (payload.type === 'url_verification') return { status: 200, body: { challenge: payload.challenge, note: TOKEN } };
  return { status: 200, body: { ok: true, note: TOKEN } };
};

const unconfiguredWorker: Answer = async ({ url }) => {
  if (url.endsWith('/healthz')) return { status: 200, body: { ok: true, slack: false, note: TOKEN } };
  return { status: 503, body: { error: 'slack_not_configured', note: TOKEN } };
};

describe('slack live check: health', () => {
  const withSecret = () => ['health', '--connect', `${CONNECT}/`, '--signing-secret-file', secretFile];

  it('health passes a configured Worker and sends six requests', async () => {
    const result = await run(withSecret(), configuredWorker);
    expect(result.lines).toEqual([
      'ok   healthz',
      'ok   install-without-state',
      'ok   events-bad-signature',
      'ok   interactivity-bad-signature',
      'ok   events-stale',
      'ok   events-challenge',
    ]);
    expect(result.code).toBe(0);
    expect(result.sent.map((s) => s.url.slice(CONNECT.length))).toEqual([
      '/healthz',
      '/i/slack/install',
      '/i/slack/events',
      '/i/slack/interactivity',
      '/i/slack/events',
      '/i/slack/events',
    ]);
  });

  it('health names slack_not_configured and never echoes a body', async () => {
    const result = await run(withSecret(), unconfiguredWorker);
    expect(result.code).toBe(1);
    expect(result.lines[0]).toBe('FAILED healthz: slack_not_configured');
    expect(result.lines.every((line) => line.startsWith('FAILED'))).toBe(true);
    expect(result.sent).toHaveLength(6);
    expect(result.output).not.toContain(TOKEN);

    const unknownCode = await run(withSecret(), async () => ({ status: 401, body: { error: TOKEN } }));
    expect(unknownCode.code).toBe(1);
    expect(unknownCode.lines[2]).toBe('FAILED events-bad-signature: HTTP 401');
    expect(unknownCode.output).not.toContain(TOKEN);
  });

  it('health without a secret reports two missing inputs', async () => {
    const result = await run(['health', '--connect', CONNECT], configuredWorker);
    expect(result.code).toBe(1);
    expect(result.sent).toHaveLength(4);
    expect(result.lines.filter((line) => line.startsWith('FAILED'))).toEqual([
      'FAILED events-stale: no signing secret',
      'FAILED events-challenge: no signing secret',
    ]);
  });

  it('health reports an unreachable Worker once per step', async () => {
    const result = await run(withSecret(), async () => { throw new TypeError(`fetch failed ${TOKEN}`); });
    expect(result.code).toBe(1);
    expect(result.sent).toHaveLength(6);
    expect(result.lines.every((line) => line.endsWith(': unreachable'))).toBe(true);
  });

  it('health fails when the Worker returns another challenge', async () => {
    const result = await run(withSecret(), async (sent) => {
      const answer = await configuredWorker(sent);
      return answer.status === 200 && sent.init ? { status: 200, body: { challenge: 'other' } } : answer;
    });
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toBe('FAILED events-challenge: HTTP 200 without the challenge');
  });
});

describe('slack live check: replay', () => {
  const args = () => [
    'replay', '--connect', CONNECT, '--signing-secret-file', secretFile,
    '--team', 'T1', '--channel', 'C1', '--ts', '1765800000.000100', '--user', 'U1', '--bot-user', 'UBOT',
  ];

  it("the Worker's own verifySlack accepts the signature", async () => {
    const { sent } = await run(args(), configuredWorker);
    expect(await verify(sent[0]!)).toBe('ok');
    const tampered = { url: sent[0]!.url, init: { ...sent[0]!.init, body: `${String(sent[0]!.init?.body)} ` } };
    expect(await verify(tampered)).toBe('bad_signature');
  });

  it('replay sends one signed mention that asks for nothing', async () => {
    const result = await run(args(), configuredWorker);
    expect(result.code).toBe(0);
    expect(result.sent).toHaveLength(1);
    expect(result.sent[0]!.url).toBe(`${CONNECT}/i/slack/events`);
    expect(new Headers(result.sent[0]!.init?.headers).get('X-Slack-Retry-Num')).toBe('1');
    const body = JSON.parse(String(result.sent[0]!.init?.body)) as { event_id: string };
    expect(readSlackEvent(body)).toEqual({
      source: 'mention',
      teamId: 'T1',
      actorId: 'U1',
      channel: 'C1',
      threadTs: null,
      rootTs: '1765800000.000100',
      eventId: 'msg:C1:1765800000.000100',
      text: '<@UBOT> thanks',
      files: 0,
    });
    expect(result.output).toContain('"duplicate"');
    expect(result.output).not.toContain(TOKEN);

    const again = await run(args(), configuredWorker);
    expect((JSON.parse(String(again.sent[0]!.init?.body)) as { event_id: string }).event_id).not.toBe(body.event_id);
  });

  it('replay sends nothing when an input is missing', async () => {
    const result = await run(args().slice(0, -2), configuredWorker);
    expect(result).toMatchObject({ code: 1, sent: [], lines: ['FAILED replay: --bot-user is missing or malformed'] });
  });
});

describe('slack live check: auth-test', () => {
  const args = () => ['auth-test', '--token-file', tokenFile];

  it('auth-test prints the error name only', async () => {
    const dead = await run(args(), async () => ({ status: 200, body: { ok: false, error: 'account_inactive', note: TOKEN } }));
    expect(dead).toMatchObject({ code: 1, lines: ['FAILED auth-test: account_inactive'] });
    expect(dead.sent).toHaveLength(1);
    expect(new Headers(dead.sent[0]!.init?.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);

    const odd = await run(args(), async () => ({ status: 200, body: { ok: false, error: `bad ${TOKEN}` } }));
    expect(odd).toMatchObject({ code: 1, lines: ['FAILED auth-test: HTTP 200'] });

    const alive = await run(args(), async () => ({ status: 200, body: { ok: true, user: 'private', team: 'private' } }));
    expect(alive).toMatchObject({ code: 0, lines: ['ok   auth-test'] });
  });
});

describe('slack live check: scan', () => {
  const noFetch: Answer = async () => { throw new Error('scan sends nothing'); };

  it('scan finds tokens and markers and prints no text', async () => {
    const file = join(dir, 'worker.log');
    await writeFile(file, [
      'clean line',
      `private ${TOKEN}`,
      'private client_secret=abc',
      'private {"response_url":"x"}',
      String.raw`private "{\"response_url\":\"x\"}"`,
      'private payload=%7B%22response_url%22%3A',
      'private pineapple',
    ].join('\n'));
    const result = await run(['scan', '--marker', 'unused', '--marker', 'pineapple', file], noFetch);
    expect(result.code).toBe(1);
    expect(result.lines).toEqual([
      `FAILED scan: ${file}:2 xox[a-z]-`,
      `FAILED scan: ${file}:3 client_secret`,
      `FAILED scan: ${file}:4 "response_url"`,
      `FAILED scan: ${file}:5 "response_url"`,
      `FAILED scan: ${file}:6 "response_url"`,
      `FAILED scan: ${file}:7 marker 2`,
    ]);
  });

  it('scan passes clean files and fails a path it cannot read', async () => {
    const file = join(dir, 'clean.log');
    await writeFile(file, 'slack-events duplicate\n');
    expect(await run(['scan', '--marker', 'pineapple', file], noFetch)).toMatchObject({ code: 0, lines: [`ok   scan ${file}`] });
    const missing = join(dir, 'missing.log');
    expect(await run(['scan', file, missing], noFetch)).toMatchObject({ code: 1 });
    expect((await run(['scan', '--marker', 'pineapple'], noFetch)).lines[0]).toMatch(/^FAILED usage: /);
  });
});
