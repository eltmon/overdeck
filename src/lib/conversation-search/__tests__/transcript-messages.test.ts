import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessTranscriptKind } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { encodeClaudeProjectDir } from '../../runtimes/storage/claude-code.js';
import { getCachedMessages } from '../../overdeck/conversation-reads.js';
import { planTranscriptIndex, readHarnessMessages, type HarnessMessage, type OtherTranscriptKind } from '../transcript-messages.js';
import { FIXTURE_CWD, FIXTURE_TS, jsonl, TRANSCRIPT_FIXTURES, TRANSCRIPT_KINDS, writeTranscript } from './transcript-fixtures.js';

const OTHER_KINDS = TRANSCRIPT_KINDS.filter((kind): kind is OtherTranscriptKind => kind !== 'claude-jsonl');

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pan-transcript-messages-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

async function read(kind: OtherTranscriptKind, path: string, from = 0): Promise<HarnessMessage[]> {
  const messages: HarnessMessage[] = [];
  for await (const message of readHarnessMessages(kind, path, from)) messages.push(message);
  return messages;
}

const acp = (role: string, content: string, extra = {}) => jsonl({ timestamp: FIXTURE_TS, role, content, ...extra });

describe('readHarnessMessages', () => {
  it.each(OTHER_KINDS)('reads the prompts and answers of %s and nothing else', async (kind) => {
    const { user, answer } = TRANSCRIPT_FIXTURES[kind];
    const path = writeTranscript(kind, home, 'conv-one', user('first question') + answer('first answer') + user('second question'));

    const messages = await read(kind, path);

    expect(messages.map(({ role, text, ts, origin }) => ({ role, text, ts, origin }))).toEqual([
      { role: 'user', text: 'first question', ts: FIXTURE_TS, origin: 'prompt' },
      { role: 'assistant', text: 'first answer', ts: FIXTURE_TS, origin: null },
      { role: 'user', text: 'second question', ts: FIXTURE_TS, origin: 'prompt' },
    ]);
    // Reading on from any message gives exactly the rest.
    expect((await read(kind, path, messages[0]!.resumeOffset)).map((message) => message.text)).toEqual(['first answer', 'second question']);
    expect(messages[2]!.resumeOffset).toBe(statSync(path).size);
  });

  it('reads the older Codex message shape and removes the turn context', async () => {
    const event = (type: string, message: string) => jsonl({ timestamp: FIXTURE_TS, type: 'event_msg', payload: { type, message } });
    const path = writeTranscript('codex-rollout-jsonl', home, 'conv-one',
      event('user_message', '<overdeck-turn-context>\nmemory\n</overdeck-turn-context>\n\nold question') + event('agent_message', 'old answer'));

    expect((await read('codex-rollout-jsonl', path)).map((message) => message.text)).toEqual(['old question', 'old answer']);
  });

  it('joins the pieces of an ACP answer, also when a word is cut in two', async () => {
    const path = writeTranscript('acp-jsonl', home, 'conv-one',
      acp('assistant', 'the mock') + acp('system', 'queued', { event: 'prompt_queued' }) + acp('system', 'slow', { event: 'prompt_stalled' })
      + acp('assistant', 'up is ready') + acp('tool', '') + acp('assistant', 'next'));

    expect((await read('acp-jsonl', path)).map((message) => message.text)).toEqual(['the mockup is ready', 'next']);
  });

  it('joins what Kimi writes of an ACP answer after the end of the turn, as the chat view does', async () => {
    const completed = acp('system', '', { event: 'turn_completed' });
    const path = writeTranscript('acp-jsonl', home, 'conv-one',
      acp('user', 'one') + acp('assistant', 'mock') + completed + acp('assistant', 'up') + completed + acp('user', 'two') + acp('assistant', 'second'));

    const messages = await read('acp-jsonl', path);
    expect(messages.map((message) => message.text)).toEqual(['one', 'mockup', 'two', 'second']);
    const shown = (await getCachedMessages(path, false)).messages;
    expect(shown.map((message) => message.text)).toEqual(messages.map((message) => message.text));
  });

  it('holds the resume offset of an ACP answer at its first line until something ends it', async () => {
    const question = acp('user', 'question');
    const path = writeTranscript('acp-jsonl', home, 'conv-one', question + acp('assistant', 'grow'));
    const start = Buffer.byteLength(question);
    expect((await read('acp-jsonl', path))[1]).toMatchObject({ text: 'grow', lineOffset: start, resumeOffset: start });

    appendFileSync(path, acp('assistant', 'ing'));
    const end = statSync(path).size;
    appendFileSync(path, acp('system', 'no more', { event: 'prompt_failed' }));
    expect(await read('acp-jsonl', path, start)).toMatchObject([{ text: 'growing', lineOffset: start, resumeOffset: end }]);
  });

  it.each([
    '[Overdeck] CI is green', 'The following is the Codex agent history whose request…', 'Base directory for this skill: /x',
    '<skill name="a" location="b">', '<environment_context>', '<user_instructions>', '# AGENTS.md instructions for /x', '<system-reminder>',
  ])('marks "%s" as injected', async (opener) => {
    const path = writeTranscript('codex-rollout-jsonl', home, 'conv-one', TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].user(opener));
    expect((await read('codex-rollout-jsonl', path))[0]!.origin).toBe('injected');
  });

  it('marks a Kimi prompt that a cron job wrote as injected', async () => {
    const path = writeTranscript('kimi-wire-jsonl', home, 'conv-one',
      jsonl({ type: 'turn.prompt', time: 1, origin: { kind: 'cron_job' }, input: [{ type: 'text', text: 'nightly check' }] }));
    expect((await read('kimi-wire-jsonl', path))[0]!.origin).toBe('injected');
  });

  it('gives a Muse record that was written twice once', async () => {
    const line = TRANSCRIPT_FIXTURES['muse-jsonl'].user('only once');
    const path = writeTranscript('muse-jsonl', home, 'conv-one', line + line);
    expect(await read('muse-jsonl', path)).toHaveLength(1);
  });
});

describe('planTranscriptIndex', () => {
  const WITHOUT_CWD: HarnessTranscriptKind[] = ['acp-jsonl', 'kimi-wire-jsonl'];

  it.each(TRANSCRIPT_KINDS)('takes the project of %s from its working directory', async (kind) => {
    const path = writeTranscript(kind, home, 'conv-one', '');
    expect((await planTranscriptIndex(path)).projectId).toBe(WITHOUT_CWD.includes(kind) ? '' : encodeClaudeProjectDir(FIXTURE_CWD));
  });

  it('finds the session record of Oh My Pi behind its title record', async () => {
    const path = writeTranscript('ohmypi-jsonl', home, 'conv-one', '');
    writeFileSync(path, jsonl({ type: 'title', title: '' }) + TRANSCRIPT_FIXTURES['ohmypi-jsonl'].head);
    expect((await planTranscriptIndex(path)).projectId).toBe(encodeClaudeProjectDir(FIXTURE_CWD));
  });

  it.each([
    [{ thread_source: 'guardian_review', source: { subagent: { other: 'guardian' } } }, true],
    [{ thread_source: 'subagent' }, true],
    [{ source: { subagent: 'review' } }, true],
    [{ thread_source: 'user', source: 'cli' }, false],
    [{ source: 'vscode' }, false],
  ])('session_meta %j is internal: %s', async (payload, internal) => {
    const path = writeTranscript('codex-rollout-jsonl', home, 'conv-one', '');
    writeFileSync(path, jsonl({ timestamp: FIXTURE_TS, type: 'session_meta', payload }));
    expect((await planTranscriptIndex(path)).internal).toBe(internal);
  });
});
