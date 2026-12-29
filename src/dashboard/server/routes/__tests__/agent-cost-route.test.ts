/**
 * PAN-7459 FR-6: GET /api/agents/:id/cost reads transcripts, so it follows the same price rules as the recorded cost.
 * PAN-7969: a file it cannot read is left out; any other read failure is still reported.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { encodeClaudeProjectDir } from '../../../../lib/runtimes/storage/claude-code.js';
import { getAgentCostRoute } from '../agents/control.js';

/** `override` answers a read instead of the file system; `reads` lists every path given to readFile. */
const io = vi.hoisted(() => ({
  override: undefined as ((path: string, signal?: AbortSignal) => Promise<never> | undefined) | undefined,
  reads: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      const path = String(args[0]);
      io.reads.push(path);
      const options = args[1] as { signal?: AbortSignal } | undefined;
      return io.override?.(path, options?.signal) ?? actual.readFile(...args);
    },
    readdir: (...args: Parameters<typeof actual.readdir>) =>
      io.override?.(String(args[0])) ?? actual.readdir(...args),
  };
});

const FIXTURE = join(import.meta.dirname, '../../../../lib/costs/__tests__/fixtures/claude/advisor-session.jsonl');
const AGENT_ID = 'agent-pan-7459';
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
let home: string;
let projectDir: string;

beforeEach(() => {
  io.override = undefined;
  io.reads.length = 0;
  home = mkdtempSync(join(tmpdir(), 'pan-7459-agent-cost-'));
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');

  const workspace = join(home, 'work');
  const agentDir = join(home, '.overdeck', 'agents', AGENT_ID);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'state.json'), JSON.stringify({
    id: AGENT_ID, issueId: 'PAN-7459', workspace, model: 'claude-opus-5-6', role: 'work', status: 'stopped', startedAt: '2026-12-26T00:00:00.000Z',
  }));
  projectDir = join(home, '.claude', 'projects', encodeClaudeProjectDir(workspace));
});

afterEach(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** The route as an Effect, so a test can fork and interrupt it. */
function costRequest(id = AGENT_ID) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/agents/${id}/cost`));
  return Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(getAgentCostRoute),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  ));
}

async function getCost(id = AGENT_ID) {
  const response = await Effect.runPromise(costRequest(id));
  const body = JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as {
    cost: number; model: string; tokens: unknown; error?: string;
  };
  return { status: response.status, body };
}

function writeProjectFile(name: string, content: string): string {
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, name);
  writeFileSync(path, content);
  return path;
}

const usageLine = (requestId: string, input: number, output: number) => JSON.stringify({
  requestId,
  message: { model: 'claude-opus-5-6', usage: { input_tokens: input, output_tokens: output } },
});

/** One request of 1 000 input and 500 output tokens: $0.014 at Opus 5.6 prices. */
const VALID_SESSION = `${usageLine('r1', 1_000, 500)}\n`;
/** A second session, which a test leaves out of the index to show that the directory was not scanned. */
const OTHER_SESSION = `${usageLine('r2', 2_000, 100)}\n`;

async function expectCost(input: number, output: number, cost: number): Promise<void> {
  const { status, body } = await getCost();
  expect(status).toBe(200);
  expect(body.tokens).toEqual({ input, output, cacheRead: 0, cacheWrite: 0 });
  expect(body.cost).toBeCloseTo(cost, 10);
}

const fsError = (code: string) => Object.assign(new Error(`${code}: simulated read failure`), { code });

/** Fails every read of the path that ends in `suffix` with `code`. */
function failReads(suffix: string, code: string): void {
  io.override = (path) => (path.endsWith(suffix) ? Promise.reject(fsError(code)) : undefined);
}

describe('GET /api/agents/:id/cost', () => {
  it('counts advisor calls and 1-hour cache writes in the cost, and only the requests in the tokens', async () => {
    mkdirSync(projectDir, { recursive: true });
    copyFileSync(FIXTURE, join(projectDir, 'session.jsonl'));

    const { status, body } = await getCost();

    expect(status).toBe(200);
    expect(body.cost).toBeCloseTo(2.8061, 4);
    expect(body).toMatchObject({ model: 'claude-opus-5-6', tokens: { input: 16, output: 7_748, cacheRead: 985_341, cacheWrite: 128_583 } });
  });

  it('scans the directory when the index cannot be read', async () => {
    writeProjectFile('valid.jsonl', VALID_SESSION);
    mkdirSync(join(projectDir, 'sessions-index.json'));

    await expectCost(1_000, 500, 0.014);
  });

  it.each(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM'])('scans the directory when the index read fails with %s', async (code) => {
    writeProjectFile('valid.jsonl', VALID_SESSION);
    writeProjectFile('sessions-index.json', JSON.stringify({ entries: [] }));
    failReads('sessions-index.json', code);

    await expectCost(1_000, 500, 0.014);
  });

  it('skips a file that vanished after the listing', async () => {
    writeProjectFile('valid.jsonl', VALID_SESSION);
    symlinkSync(join(projectDir, 'gone'), join(projectDir, 'a.jsonl'));

    await expectCost(1_000, 500, 0.014);
  });

  it('skips an indexed session it cannot read', async () => {
    const valid = writeProjectFile('valid.jsonl', VALID_SESSION);
    writeProjectFile('unlisted.jsonl', OTHER_SESSION);
    mkdirSync(join(projectDir, 'folder'));
    writeProjectFile('sessions-index.json', JSON.stringify({
      entries: [{ fullPath: join(projectDir, 'folder') }, { fullPath: valid }],
    }));

    await expectCost(1_000, 500, 0.014);
  });

  it.each([
    ['is not JSON', 'not json'],
    ['is null', 'null'],
    ['has entries that are not a list', JSON.stringify({ entries: 7 })],
  ])('ignores a malformed index that %s', async (_name, content) => {
    writeProjectFile('valid.jsonl', VALID_SESSION);
    writeProjectFile('sessions-index.json', content);

    await expectCost(1_000, 500, 0.014);
  });

  it('skips unusable index entries', async () => {
    const valid = writeProjectFile('valid.jsonl', VALID_SESSION);
    writeProjectFile('unlisted.jsonl', OTHER_SESSION);
    writeProjectFile('sessions-index.json', JSON.stringify({
      entries: [{ fullPath: 5 }, null, { fullPath: '' }, { fullPath: join(projectDir, 'missing.jsonl') }, { fullPath: valid }],
    }));

    await expectCost(1_000, 500, 0.014);
  });

  it('answers zero without a project directory', async () => {
    await expectCost(0, 0, 0);
  });

  it('answers 404 for an unknown agent', async () => {
    const { status, body } = await getCost('agent-pan-0');

    expect(status).toBe(404);
    expect(body).toEqual({ error: 'Agent not found' });
  });

  it('counts a repeated usage ID once and skips malformed lines', async () => {
    writeProjectFile('a.jsonl', `${usageLine('r1', 1_000, 500)}\n{broken\n${usageLine('r2', 2_000, 100)}\n`);
    writeProjectFile('b.jsonl', VALID_SESSION);

    await expectCost(3_000, 600, 0.024);
  });

  it.each([
    ['a session file', 'broken.jsonl'],
    ['the index', 'sessions-index.json'],
    ['the directory listing', 'work'],
  ])('answers 500 for an unexpected read failure of %s', async (_name, suffix) => {
    writeProjectFile('valid.jsonl', VALID_SESSION);
    writeProjectFile('broken.jsonl', OTHER_SESSION);
    writeProjectFile('sessions-index.json', JSON.stringify({ entries: [] }));
    failReads(suffix, 'EIO');

    const { status, body } = await getCost();

    expect(status).toBe(500);
    expect(body).toEqual({ error: 'EIO: simulated read failure' });
  });

  it('stops reading when the request is cancelled', async () => {
    writeProjectFile('a.jsonl', VALID_SESSION);
    writeProjectFile('b.jsonl', OTHER_SESSION);
    let readSignal: AbortSignal | undefined;
    io.override = (path, signal) => {
      if (!path.endsWith('.jsonl')) return undefined;
      readSignal = signal;
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    };
    const sessionReads = () => io.reads.filter((path) => path.endsWith('.jsonl'));

    const fiber = Effect.runFork(costRequest());
    await eventually(() => expect(sessionReads()).toHaveLength(1));
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(readSignal?.aborted).toBe(true);
    expect(sessionReads()).toHaveLength(1);
  });
});
