/**
 * PAN-6128: a cold read of the newest messages of a long Claude conversation with hundreds of
 * subagents. Never runs on CI:
 *
 *   VITEST_INCLUDE_BENCH=1 npx vitest run tests/bench/conversation-history-load.bench.ts
 *
 * Both time limits need a machine whose load is below its number of cores.
 */
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { link, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { CONVERSATION_JUMP_PAGE_MAX_ROWS, decodeTimelineCursor, type ChatMessage, type WorkLogEntry } from '@overdeck/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-6128-history-bench-'));
process.env.OVERDECK_HOME = TEST_HOME;

vi.mock('../../src/dashboard/server/event-store.js', () => ({
  getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
}));

const { getConversationMessagesRead } = await import('../../src/lib/overdeck/conversation-reads.js');
const { createConversation } = await import('../../src/lib/overdeck/conversations.js');
const { closeOverdeckDatabase } = await import('../../src/lib/overdeck/infra.js');
const { subagentsDirFor } = await import('../../src/dashboard/server/services/conversation/subagents.js');

const TRANSCRIPT_BYTES = 89 * 1024 * 1024;
const TOOL_RESULT = 'result line of a tool call\n'.repeat(270); // 7 KB
const SUBAGENTS = 300;

const source = join(TEST_HOME, 'source.jsonl');
let turns = 0;

/** One turn: a prompt, a reply with a tool call, and the result of that call. */
function turnRecords(turn: number): string {
  const timestamp = new Date(Date.UTC(2026, 0, 1) + turn * 1000).toISOString();
  const record = (value: object) => `${JSON.stringify({ ...value, timestamp, sessionId: 'bench', cwd: TEST_HOME })}\n`;
  return record({ type: 'user', uuid: `prompt-${turn}`, message: { role: 'user', content: `prompt ${turn}` } })
    + record({
      type: 'assistant',
      uuid: `reply-${turn}`,
      message: {
        id: `msg_${turn}`,
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [
          { type: 'text', text: `reply ${turn}` },
          { type: 'tool_use', id: `toolu_${turn}`, name: 'Bash', input: { command: `echo ${turn}` } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    })
    + record({
      type: 'user',
      uuid: `result-${turn}`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${turn}`, content: TOOL_RESULT }] },
    });
}

function* transcript(): Generator<string> {
  for (let bytes = 0; bytes < TRANSCRIPT_BYTES;) {
    const records = turnRecords(turns++);
    bytes += records.length;
    yield records;
  }
}

let copies = 0;
/** The caches are keyed by path, so each timed read gets its own transcript name and metadata files. */
async function coldConversation(subagents: number): Promise<string> {
  const name = `history-bench-${++copies}`;
  const sessionFile = join(TEST_HOME, `${name}.jsonl`);
  await link(source, sessionFile);
  const dir = subagentsDirFor(sessionFile);
  await mkdir(dir, { recursive: true });
  await Promise.all(Array.from({ length: subagents }, (_, index) => writeFile(
    join(dir, `agent-a${index}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: `subagent ${index}`, toolUseId: `toolu_agent_${index}`, spawnDepth: 1 }),
  )));
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, title: name, model: 'claude-sonnet-5' });
  return name;
}

interface Body {
  messages: ChatMessage[];
  workLog: WorkLogEntry[];
  subagents?: unknown[];
  window?: { cursor: string | null; hasOlder: boolean };
}

async function read(name: string, options?: Parameters<typeof getConversationMessagesRead>[3]): Promise<Body> {
  const deps = {
    resolveSessionFile: async () => join(TEST_HOME, `${name}.jsonl`),
    shouldReportUnresolvedLiveSession: () => false,
  };
  const response = await getConversationMessagesRead(name, deps, undefined, options);
  expect(response.status ?? 200).toBe(200);
  return response.body as Body;
}

async function timedColdRead(subagents: number): Promise<number> {
  const name = await coldConversation(subagents);
  const started = performance.now();
  const body = await read(name);
  const elapsed = performance.now() - started;
  expect(body.messages.length + body.workLog.length).toBeGreaterThan(0);
  expect(body.subagents).toHaveLength(subagents);
  return elapsed;
}

/** Runs `measure` while every turn of the event loop also blocks for 5 ms, as on a busy server. */
async function onBusyLoop<T>(measure: () => Promise<T>): Promise<T> {
  let busy = true;
  const block = () => {
    if (!busy) return;
    const until = performance.now() + 5;
    while (performance.now() < until);
    setImmediate(block);
  };
  setImmediate(block);
  try {
    return await measure();
  } finally {
    busy = false;
  }
}

/** The generated row a message or work entry shows: its kind and its turn. */
function rowsOf(body: Body): string[] {
  return [
    ...body.messages.map((message) => message.text.trim()),
    ...body.workLog.map((entry) => `tool ${entry.id.replace(/\D+/g, '')}`),
  ];
}

beforeAll(async () => {
  await pipeline(Readable.from(transcript()), createWriteStream(source));
}, 120_000);

afterAll(() => {
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('conversation history load bench (PAN-6128)', () => {
  it('reads the newest messages of an 89 MB transcript with 300 subagents in under 1 s', async () => {
    const elapsed = await timedColdRead(SUBAGENTS);
    console.log(`cold read, idle loop: ${elapsed.toFixed(0)} ms`);
    expect(elapsed).toBeLessThan(1_000);
  }, 60_000);

  it('loses at most 500 ms to 300 subagents on a busy event loop', async () => {
    const differences: number[] = [];
    for (let pair = 0; pair < 3; pair++) {
      // Alternate which side goes first.
      const times = new Map<number, number>();
      for (const subagents of pair % 2 === 0 ? [0, SUBAGENTS] : [SUBAGENTS, 0]) {
        times.set(subagents, await onBusyLoop(() => timedColdRead(subagents)));
      }
      console.log(`busy loop, pair ${pair + 1}: ${times.get(0)!.toFixed(0)} ms without subagents, ${times.get(SUBAGENTS)!.toFixed(0)} ms with ${SUBAGENTS}`);
      differences.push(times.get(SUBAGENTS)! - times.get(0)!);
    }
    const median = differences.sort((a, b) => a - b)[1]!;
    console.log(`busy loop, median cost of ${SUBAGENTS} subagents: ${median.toFixed(0)} ms`);
    expect(median).toBeLessThanOrEqual(500);
  }, 120_000);

  it('pages back to the first row and receives each row once', async () => {
    const name = await coldConversation(0);
    let body = await read(name);
    const rows = rowsOf(body);
    while (body.window?.hasOlder) {
      body = await read(name, { mode: 'page', before: decodeTimelineCursor(body.window.cursor!)!, limit: CONVERSATION_JUMP_PAGE_MAX_ROWS });
      rows.push(...rowsOf(body));
    }
    expect(rows).toHaveLength(turns * 3);
    expect(new Set(rows)).toEqual(new Set(
      Array.from({ length: turns }, (_, turn) => [`prompt ${turn}`, `reply ${turn}`, `tool ${turn}`]).flat(),
    ));
  }, 120_000);
});
