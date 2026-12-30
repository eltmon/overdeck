/** Made-up transcripts of every kind, in the folder layout of the harness, below a temp home (PAN-2649). */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HarnessTranscriptKind } from '@overdeck/contracts';

import { claudeProjectsRoot, encodeClaudeProjectDir } from '../../runtimes/storage/claude-code.js';
import { acpTranscriptPath } from '../../runtimes/storage/acp.js';
import { codexAgentSessionsDir } from '../../runtimes/storage/codex.js';
import { kimiWirePath } from '../../runtimes/storage/kimi-code.js';
import { museSessionsRoot } from '../../runtimes/storage/muse.js';
import { piSessionsRoot } from '../../runtimes/storage/pi.js';
import { primeAgentSessionDir } from '../../runtimes/storage/prime-agent.js';

export const FIXTURE_CWD = '/home/someone/Projects/example';
export const FIXTURE_TS = '2026-12-29T10:00:00.000Z';

export interface TranscriptFixture {
  /** The path of agent `name`'s transcript; `name` also makes the session id differ. */
  path(home: string, name: string): string;
  /** What the harness writes before the first message. */
  head: string;
  user(text: string): string;
  /** A finished answer, with thinking and tool records around it. */
  answer(text: string): string;
}

export function jsonl(...records: unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

/** A UUID-shaped id that ends in digits derived from `name`. */
export function fixtureUuid(name: string): string {
  const digits = [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 1e12, 7);
  return `01a2c000-0000-7000-8000-${String(digits).padStart(12, '0')}`;
}

const agentsRoot = (home: string): string => join(home, '.overdeck', 'agents');

let recordCount = 0;
const nextId = (prefix: string): string => `${prefix}-${++recordCount}`;

function piRecords(): Pick<TranscriptFixture, 'head' | 'user' | 'answer'> {
  const message = (role: string, content: unknown[], extra = {}): unknown => ({
    type: 'message', id: nextId('pi'), parentId: null, timestamp: FIXTURE_TS, message: { role, content, ...extra },
  });
  return {
    head: jsonl({ type: 'session', version: 3, id: 'x', timestamp: FIXTURE_TS, cwd: FIXTURE_CWD }),
    user: (text) => jsonl(message('user', [{ type: 'text', text }])),
    answer: (text) => jsonl(
      message('assistant', [{ type: 'thinking', thinking: 'hiddenthought' }, { type: 'toolCall', id: 't', name: 'bash', arguments: { command: 'hiddencommand' } }]),
      message('toolResult', [{ type: 'text', text: 'hiddenoutput' }], { toolCallId: 't', toolName: 'bash' }),
      message('assistant', [{ type: 'text', text }], { stopReason: 'stop' }),
    ),
  };
}

const acp = (role: string, content: string, extra = {}): unknown => ({ timestamp: FIXTURE_TS, role, content, ...extra });
const kimi = (event: unknown): unknown => ({ type: 'context.append_loop_event', time: Date.parse(FIXTURE_TS), event });
const muse = (event: unknown): unknown => ({
  id: nextId('muse'), recorded_at: Date.parse(FIXTURE_TS) * 1000, payload_type: 'runtime.run.event', payload: { kind: 'run', run_id: 'r', event },
});

export const TRANSCRIPT_FIXTURES: Record<HarnessTranscriptKind, TranscriptFixture> = {
  'claude-jsonl': {
    path: (home, name) => join(claudeProjectsRoot(home), encodeClaudeProjectDir(FIXTURE_CWD), `${fixtureUuid(name)}.jsonl`),
    head: '',
    user: (text) => jsonl({ type: 'user', uuid: nextId('claude'), timestamp: FIXTURE_TS, message: { role: 'user', content: text } }),
    answer: (text) => jsonl({ type: 'assistant', uuid: nextId('claude'), timestamp: FIXTURE_TS, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  },
  'codex-rollout-jsonl': {
    path: (home, name) => join(codexAgentSessionsDir(join(agentsRoot(home), name)), '2026', '12', '29', `rollout-2026-12-29T10-00-00-${fixtureUuid(name)}.jsonl`),
    head: jsonl({ timestamp: FIXTURE_TS, type: 'session_meta', payload: { id: 'x', cwd: FIXTURE_CWD, source: 'vscode' } }),
    user: (text) => jsonl({ timestamp: FIXTURE_TS, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } }),
    answer: (text) => jsonl(
      { timestamp: FIXTURE_TS, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', content: [{ type: 'text', text: 'hiddenthought' }] } } },
      { timestamp: FIXTURE_TS, type: 'response_item', payload: { type: 'function_call_output', output: 'hiddenoutput' } },
      { timestamp: FIXTURE_TS, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text }] } } },
    ),
  },
  'ohmypi-jsonl': {
    path: (home, name) => join(piSessionsRoot(join(agentsRoot(home), name)), `2026-12-29T10-00-00-000Z_${fixtureUuid(name)}.jsonl`),
    ...piRecords(),
  },
  'prime-agent-jsonl': {
    path: (home, name) => join(primeAgentSessionDir(name, agentsRoot(home)), `${fixtureUuid(name)}.jsonl`),
    ...piRecords(),
  },
  'acp-jsonl': {
    path: (home, name) => acpTranscriptPath(name, agentsRoot(home)),
    head: '',
    user: (text) => jsonl(acp('system', text, { event: 'prompt_queued' }), acp('user', text)),
    answer: (text) => jsonl(
      acp('thought', 'hiddenthought'),
      acp('tool', 'hiddenoutput', { toolCalls: [{ toolCallId: nextId('tool'), title: 'hiddencommand', status: 'completed', data: {} }] }),
      acp('assistant', text.slice(0, Math.floor(text.length / 2))),
      acp('assistant', text.slice(Math.floor(text.length / 2))),
      acp('system', '', { event: 'turn_completed', stopReason: 'end_turn' }),
    ),
  },
  'kimi-wire-jsonl': {
    path: (home, name) => kimiWirePath(join(home, '.kimi-code'), FIXTURE_CWD, `session_${fixtureUuid(name)}`),
    head: jsonl({ type: 'metadata', created_at: Date.parse(FIXTURE_TS) }),
    user: (text) => jsonl({ type: 'turn.prompt', time: Date.parse(FIXTURE_TS), origin: { kind: 'user' }, input: [{ type: 'text', text }] }),
    answer: (text) => jsonl(
      kimi({ type: 'content.part', part: { type: 'think', think: 'hiddenthought' } }),
      kimi({ type: 'tool.call', toolCallId: 't', name: 'bash', args: { command: 'hiddencommand' } }),
      kimi({ type: 'tool.result', toolCallId: 't', result: { output: 'hiddenoutput' } }),
      kimi({ type: 'content.part', turnId: '1', part: { type: 'text', text } }),
    ),
  },
  'muse-jsonl': {
    path: (home, name) => join(museSessionsRoot(name, agentsRoot(home)), '2026', '12', '29', fixtureUuid(name), 'session.jsonl'),
    head: jsonl(
      { retained_frame: 'session_permission_transaction', children: [] },
      { id: 'meta', recorded_at: Date.parse(FIXTURE_TS) * 1000, payload_type: 'runtime.session.metadata', payload: { kind: 'metadata', record: { model_id: 'm', workspace_root: FIXTURE_CWD } } },
    ),
    user: (text) => jsonl(muse({ kind: 'started', prompt: text })),
    answer: (text) => jsonl(
      muse({ kind: 'resource_usage_sampled', text: 'hiddenoutput' }),
      muse({ kind: 'assistant_message_committed', message_id: nextId('muse-message'), text }),
      muse({ kind: 'terminal', terminal: 'completed' }),
    ),
  },
};

export const TRANSCRIPT_KINDS = Object.keys(TRANSCRIPT_FIXTURES) as HarnessTranscriptKind[];

/** Write `body` after the head of the kind and return the path. */
export function writeTranscript(kind: HarnessTranscriptKind, home: string, name: string, body: string): string {
  const fixture = TRANSCRIPT_FIXTURES[kind];
  const path = fixture.path(home, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, fixture.head + body);
  return path;
}
