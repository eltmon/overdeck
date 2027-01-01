/** PAN-8371: the proof that an agent answered a prompt, for every kind of session file. */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TranscriptCandidateKind } from '../../session-history.js';
import { searchAnsweredMarker, transcriptAnsweredMarker } from '../transcript-turn.js';

const MARKER = 'saved-mail-20261231T215228-1a2b3c4d';
const PROMPT = `continue\n\nEnd of saved messages (${MARKER}).`;

const codex = (payload: unknown) => ({ type: 'response_item', payload });
const kimi = (event: unknown) => ({ type: 'context.append_loop_event', event });
const pi = (role: string, extra: object = {}) => ({ type: 'message', message: { role, content: [], ...extra } });
const muse = (event: unknown) => ({ payload_type: 'runtime.run.event', payload: { kind: 'run', run_id: 'r', event } });
const claudeAnswer = (model: string) => ({ type: 'assistant', message: { role: 'assistant', model, content: [] } });

const piPrompt = { type: 'message', message: { role: 'user', content: [{ type: 'text', text: PROMPT }] } };
const piCases = { prompt: [piPrompt], noAnswer: [pi('assistant', { stopReason: 'error' }), pi('toolResult')], answers: [pi('assistant', { stopReason: 'toolUse' })] };

const CASES: Record<TranscriptCandidateKind, { prompt: unknown[]; noAnswer: unknown[]; answers: unknown[] }> = {
  claude: {
    prompt: [{ type: 'user', message: { role: 'user', content: PROMPT } }],
    noAnswer: [claudeAnswer('<synthetic>'), { type: 'system', subtype: 'compact_boundary' }],
    answers: [claudeAnswer('claude-opus-5-6')],
  },
  codex: {
    // Codex gets a pointer to kickoff.md: the id shows up in the output of the read.
    prompt: [codex({ type: 'function_call', name: 'shell' }), codex({ type: 'function_call_output', output: PROMPT })],
    noAnswer: [codex({ type: 'message', role: 'user' }), { type: 'event_msg', payload: { type: 'token_count' } }],
    answers: [
      codex({ type: 'reasoning' }), codex({ type: 'message', role: 'assistant' }), codex({ type: 'custom_tool_call' }),
    ],
  },
  kimi: {
    prompt: [{ type: 'turn.prompt', input: [{ type: 'text', text: PROMPT }] }],
    noAnswer: [kimi({ type: 'step.begin' }), kimi({ type: 'tool.result' })],
    answers: [kimi({ type: 'content.part' }), kimi({ type: 'tool.call' })],
  },
  pi: piCases,
  ohmypi: piCases,
  'prime-agent': piCases,
  acp: {
    prompt: [{ role: 'system', event: 'prompt_queued', content: PROMPT }, { role: 'user', content: PROMPT }],
    noAnswer: [{ role: 'system', event: 'prompt_failed' }],
    answers: [{ role: 'assistant', content: 'ok' }, { role: 'thought', content: 'hm' }, { role: 'tool', content: '' }],
  },
  muse: {
    prompt: [muse({ kind: 'started', prompt: PROMPT })],
    noAnswer: [muse({ kind: 'resource_usage_sampled' }), muse({ kind: 'model_completed' }), muse({ kind: 'terminal' })],
    answers: [
      muse({ kind: 'assistant_message_committed', text: 'ok' }), muse({ kind: 'model_completed', usage: { output_tokens: 3 } }),
    ],
  },
};

let dir: string;
let path: string;
const jsonl = (records: readonly unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-8371-marker-'));
  path = join(dir, 'session.jsonl');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('transcriptAnsweredMarker', () => {
  const kinds = Object.keys(CASES) as TranscriptCandidateKind[];

  it.each(kinds)('%s: false with only the prompt, true with an answer after it', async (kind) => {
    const { prompt, noAnswer, answers } = CASES[kind];
    const open = jsonl([...answers, ...prompt, ...noAnswer]);
    writeFileSync(path, open);
    expect(await transcriptAnsweredMarker(kind, path, MARKER)).toBe(false);
    for (const answer of answers) {
      writeFileSync(path, open + jsonl([answer]));
      expect(await transcriptAnsweredMarker(kind, path, MARKER)).toBe(true);
      expect(await transcriptAnsweredMarker(kind, path, 'saved-mail-another-id')).toBe(false);
    }
  });

  it.each([
    ['claude', { type: 'queue-operation', operation: 'enqueue', content: PROMPT }],
    ['acp', { role: 'system', event: 'prompt_queued', content: PROMPT }],
  ] as const)('%s: a prompt that only waits in the queue is no match', async (kind, queued) => {
    writeFileSync(path, jsonl([queued, ...CASES[kind].answers]));
    expect(await transcriptAnsweredMarker(kind, path, MARKER)).toBe(false);
  });

  it('is false for a missing file and for a folder', async () => {
    expect(await transcriptAnsweredMarker('claude', path, MARKER)).toBe(false);
    expect(await transcriptAnsweredMarker('claude', dir, MARKER)).toBe(false);
  });

  it('reads on from an earlier search, also over a record that was cut', async () => {
    const answer = JSON.stringify(CASES.claude.answers[0]);
    writeFileSync(path, jsonl(CASES.claude.prompt) + answer.slice(0, 20));
    const first = await searchAnsweredMarker('claude', path, MARKER);
    expect(first).toEqual({ offset: jsonl(CASES.claude.prompt).length, seen: true, answered: false });

    appendFileSync(path, answer.slice(20)); // no newline yet
    expect((await searchAnsweredMarker('claude', path, MARKER, first)).answered).toBe(true);
  });

  it('finds the answer in a file larger than one read', async () => {
    const filler = { type: 'user', message: { role: 'user', content: 'ü'.repeat(700_000) } };
    writeFileSync(path, jsonl([filler, ...CASES.claude.prompt, filler, ...CASES.claude.answers]));
    expect(await transcriptAnsweredMarker('claude', path, MARKER)).toBe(true);
  });
});
