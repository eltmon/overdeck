import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { messageAgent, emitActivityEntry } = vi.hoisted(() => ({
  messageAgent: vi.fn(async (..._args: unknown[]) => ({ delivered: true })),
  emitActivityEntry: vi.fn(),
}));
vi.mock('../../../../lib/agents/messaging.js', () => ({ messageAgent }));
vi.mock('../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/activity-logger.js')>()),
  emitActivityEntry,
}));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { SIGN_IN_TELL_AFTER_MS } from '../../../../lib/browser/sign-in/watch.js';
import { OTHER_AGENT, resetSignInAuth, signInHarness, stopSignInHarness } from './sign-in-harness.js';

// PAN-7797 NFR-1: a code that is in the page's address, title, console and network entries while a
// person signs in reaches no sink.

const LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const;

beforeEach(() => {
  resetSignInAuth();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  vi.useRealTimers();
  messageAgent.mockClear();
  emitActivityEntry.mockClear();
  await stopSignInHarness();
  vi.restoreAllMocks();
});

it('keeps a code of the page out of logs, rows, activity, answers and the message to the agent', async () => {
  // Built at run time: a literal that looks like a secret would stop the push.
  const code = ['xo', 'xb', String(Date.now()), 'made', 'up'].join('-');
  const logged: string[] = [];
  for (const level of LEVELS) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((arg) => (arg instanceof Error ? `${arg.stack}` : JSON.stringify(arg))).join(' ')));

  const { call, openTab, personOpens } = signInHarness();
  const { tabId, page, tab, fields } = await openTab(`https://slack.com/signin?code=${code}`);
  const fill = () => {
    page.load(`https://slack.com/z/${code}?code=${code}`, `Your code ${code}`);
    tab.consoleEntries.push({ level: 'log', text: code, timestamp: 1 } as never);
    tab.networkEntries.push({ url: `https://slack.com/?code=${code}`, method: 'GET', timestamp: 1 } as never);
  };
  const answers: unknown[] = [];
  const ask = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const answer = await call(OTHER_AGENT, method, path, body);
    answers.push(answer);
    return answer;
  };

  const { requestId } = (await ask('POST', '/api/browser/agent/sign-in', { browser: 'overdeck', why: 'It stays open for hours.', tabId, site: 'Slack', reason: 'Create the app' })).body as { requestId: string };
  await personOpens(tabId);
  fill();
  await vi.advanceTimersByTimeAsync(5_000);
  await ask('POST', '/api/browser/agent/sign-in', { browser: 'overdeck', why: 'It stays open for hours.', tabId, site: 'Slack', reason: 'Create the app' });
  for (const name of ['console', 'network', 'snapshot', 'screenshot']) {
    expect(await ask('POST', `/api/browser/agent/${name}`, { tabId })).toMatchObject({ status: 409, body: { error: 'browser_sign_in_pending' } });
  }
  expect((await ask('GET', `/api/browser/agent/status?tabId=${tabId}`)).body).toMatchObject({ url: 'https://slack.com', title: null });
  await ask('GET', '/api/browser/agent/tabs');
  await ask('GET', '/api/browser/agent/notes');
  // A look that fails names no more than the kind of the error.
  const url = page.url.bind(page);
  page.url = () => { throw new TypeError(`bad ${code}`); };
  await vi.advanceTimersByTimeAsync(1_000);
  page.url = url;
  expect(logged.join('\n')).toContain('[sign-in]');

  const wait = ask('GET', `/api/browser/agent/sign-in/${requestId}/wait?timeoutMs=1000`);
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await wait).body).toMatchObject({ status: 'pending' });

  fields.count = 0;
  expect(await call({ credential: { kind: 'root-session' } }, 'POST', `/api/agent-requests/${requestId}/sign-in`, { outcome: 'done' })).toMatchObject({ status: 200 });
  expect(tab.consoleEntries).toEqual([]);
  expect(tab.networkEntries).toEqual([]);
  await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS);
  await eventually(() => expect(messageAgent).toHaveBeenCalledOnce());
  await ask('GET', `/api/browser/agent/sign-in/${requestId}/wait?timeoutMs=1`);

  const rows = getOverdeckDatabase().prepare('SELECT * FROM agent_requests').all();
  expect(rows).toHaveLength(1);
  expect(emitActivityEntry).toHaveBeenCalled();
  const sinks = { logged, rows, activity: emitActivityEntry.mock.calls, answers, messages: messageAgent.mock.calls };
  for (const [name, sink] of Object.entries(sinks)) expect(JSON.stringify(sink), name).not.toContain(code);
});

it("keeps the address of a sign-in in the operator's own browser out of logs, activity, answers and the message (PAN-7838)", async () => {
  const state = ['st', 'ate', String(Date.now())].join('-');
  const logged: string[] = [];
  for (const level of LEVELS) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
  const { call } = signInHarness();
  const url = `https://slack.com/oauth?state=${state}`;
  const answers = [await call(OTHER_AGENT, 'POST', '/api/browser/agent/sign-in', { url, site: 'Slack', reason: 'Create the app' })];
  const { requestId } = answers[0].body as { requestId: string };
  answers.push(await call(OTHER_AGENT, 'POST', '/api/browser/agent/sign-in', { url: `http://localhost/?state=${state}`, site: 'Slack', reason: 'x' }));
  answers.push(await call({ credential: { kind: 'root-session' } }, 'POST', `/api/agent-requests/${requestId}/sign-in`, { outcome: 'done' }));
  await vi.advanceTimersByTimeAsync(SIGN_IN_TELL_AFTER_MS);
  await eventually(() => expect(messageAgent).toHaveBeenCalledOnce());
  answers.push(await call(OTHER_AGENT, 'GET', `/api/browser/agent/sign-in/${requestId}/wait?timeoutMs=1`));

  expect(answers.map(({ status }) => status)).toEqual([201, 400, 200, 200]);
  expect(emitActivityEntry).toHaveBeenCalledOnce();
  const sinks = { logged, activity: emitActivityEntry.mock.calls, answers, messages: messageAgent.mock.calls };
  for (const [name, sink] of Object.entries(sinks)) expect(JSON.stringify(sink), name).not.toContain(state);
});
