/**
 * PAN-8349: a Codex message whose thread another process still holds. The host waits up to 10 s, and the sender must
 * wait longer than the host: a sender that gives up reports a failure, or types the message into the pane as well,
 * and the host runs the message anyway. Real delivery, host and manager; only the Codex process is a fake.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT = 'agent-resume-wait';
let home: string;

vi.mock('../../tmux.js', () => ({
  sendKeys: vi.fn(() => Effect.void),
  sessionExists: vi.fn(() => Effect.succeed(false)),
  isPaneDead: vi.fn(() => Effect.succeed(false)),
}));
vi.mock('../../paths.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, get AGENTS_DIR() { return join(home, 'agents'); } };
});
vi.mock('../../runtimes/codex.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtimes/codex.js')>();
  return { ...actual, waitForCodexRollout: vi.fn(async () => null) };
});

const { deliverAgentMessage } = await import('../delivery.js');
const { sendKeys } = await import('../../tmux.js');
const { CodexAppServerHost } = await import('../../codex/app-server-host.js');
const { CodexAppServerManager } = await import('../../codex/app-server-manager.js');
const { createFakeAppServer } = await import('../../codex/__tests__/fake-app-server.js');

let host: InstanceType<typeof CodexAppServerHost>;
let codex: ReturnType<typeof createFakeAppServer>;
const sent = (method: string) => codex.messages.filter((message) => message.method === method);

/** Lets real socket and file work run until the condition holds; the faked clock stands still. */
async function until(met: () => boolean): Promise<void> {
  while (!met()) await new Promise((resolve) => setImmediate(resolve));
}

/** Moves the faked clock in small steps, with real socket work between them. */
async function pass(ms: number): Promise<void> {
  for (let step = 0; step < ms; step += 100) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'pan-8349-wait-'));
  mkdirSync(join(home, 'agents', AGENT), { recursive: true });
  writeFileSync(join(home, 'agents', AGENT, 'state.json'), JSON.stringify({
    id: AGENT, issueId: 'PAN-TEST', workspace: home, harness: 'codex', role: 'work', model: 'gpt-test', status: 'running', startedAt: new Date().toISOString(),
  }));
  vi.stubEnv('OVERDECK_HOME', home);
  vi.mocked(sendKeys).mockClear();
  codex = createFakeAppServer((message, server) => {
    if (message.method === 'thread/resume') server.send({ id: message.id, error: { message: 'thread-store conflict: thread t0 already has an active writer' } });
    else if (message.method === 'thread/start') server.send({ id: message.id, result: { thread: { id: 'fresh' } } });
    else if (message.id !== undefined) server.send({ id: message.id, result: {} });
  });
  host = new CodexAppServerHost({
    agentId: AGENT, cwd: home, overdeckHome: home, model: 'gpt-test', effort: 'high', resumeThreadId: 't0',
    manager: new CodexAppServerManager({ cwd: home, readVersion: async () => '0.180.0', spawnProcess: () => codex.child }),
    promptMemory: async ({ prompt }) => ({ text: prompt, contextChars: 0 }),
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  });
  await host.start();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await host.stop();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('a Codex message while another process holds the thread', () => {
  it('is delivered once, in a fresh thread, when the thread stays held for the full wait', async () => {
    const delivered = deliverAgentMessage(AGENT, 'hello', 'test');
    await until(() => sent('thread/resume').length === 1);
    await pass(9_900);
    expect(sent('turn/start')).toHaveLength(0);
    await pass(100);

    await expect(delivered).resolves.toEqual({ ok: true, path: 'app-server' });
    expect(sent('thread/start')).toHaveLength(1);
    expect(sent('turn/start')).toHaveLength(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it('does not wait a second time when another request waits for the same thread already', async () => {
    const other = host.handleOp({ op: 'continue-after-sign-in', failedTurnId: 'turn-0', confirmed: true });
    await until(() => sent('thread/resume').length === 1);
    const ops = vi.spyOn(host, 'handleOp');
    const delivered = deliverAgentMessage(AGENT, 'hello', 'test');
    await until(() => ops.mock.calls.length === 1);
    await pass(10_000);

    await expect(delivered).resolves.toEqual({ ok: true, path: 'app-server' });
    expect((await other).status).not.toBe(200);
    expect(sent('turn/start')).toHaveLength(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });
});
