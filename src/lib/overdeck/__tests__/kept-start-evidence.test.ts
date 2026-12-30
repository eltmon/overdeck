/**
 * PAN-8169 WI-3: whether a pasted message arrived. The files are found with the real resolver and
 * read with the real parsers, for every agent.
 */
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KNOWN_HARNESSES } from '@overdeck/contracts';

import type { RuntimeName } from '../../runtimes/types.js';
import { userRow, useTestHome } from './kept-start-harness.js';

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { conversationTranscriptMissing } = await import('../conversation-reads.js');
const { evidenceInMessages, readKeptStartEvidence } = await import('../kept-start-evidence.js');
const { kimiWirePath } = await import('../../runtimes/storage/kimi-code.js');
const { ACP_TRANSCRIPT_FILE } = await import('../../runtimes/storage/acp.js');
const { sessionFilePath } = await import('../../runtimes/storage/claude-code.js');

const FIXTURES = resolve(__dirname, '../../../../tests/fixtures');
const PARSER_FIXTURES = resolve(__dirname, '../../../dashboard/server/services/__tests__');
const SESSION_ID = '3f1f7c1e-52d5-4f0e-9a51-0a6d3f0f8169';
const AT = '2026-12-30T12:00:00.000Z';

let home: string;
let restore: () => void;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  ({ home, restore } = useTestHome());
  process.env.OVERDECK_HOME = join(home, '.overdeck');
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  restore();
});

interface Sample {
  /** Where the agent writes the transcript of this conversation. */
  file: (agentDir: string, cwd: string) => string;
  /** A recorded session, or the lines of one. */
  content: { fixture: string } | { lines: object[] };
  sent: string;
  /** Files beside the transcript that lead to it. */
  pointer?: (agentDir: string, file: string) => void;
}

const acp: Sample = {
  file: (agentDir) => join(agentDir, ACP_TRANSCRIPT_FILE),
  content: { lines: [{ timestamp: AT, role: 'user', content: 'fix the login page', source: 'operator' }] },
  sent: 'fix the login page',
};
const SAMPLES: Record<RuntimeName, Sample> = {
  'claude-code': {
    file: (_agentDir, cwd) => sessionFilePath(cwd, SESSION_ID),
    content: { lines: [{ type: 'user', uuid: 'u-1', timestamp: AT, sessionId: SESSION_ID, message: { role: 'user', content: 'fix the login page' } }] },
    sent: 'fix the login page',
  },
  pi: {
    file: (agentDir) => join(agentDir, 'sessions', `2026-12-30T12-00-00-000Z_${SESSION_ID}.jsonl`),
    content: { fixture: join(PARSER_FIXTURES, 'pi-conversation-parser.fixture.jsonl') },
    sent: 'list the files',
  },
  ohmypi: {
    file: (agentDir) => join(agentDir, 'sessions', `2026-12-30T12-00-00-000Z_${SESSION_ID}.jsonl`),
    content: { fixture: join(PARSER_FIXTURES, 'ohmypi-conversation-parser.fixture.jsonl') },
    sent: 'Use the read tool to read v.txt, then state the version.',
  },
  codex: {
    file: (agentDir) => join(agentDir, 'codex-home', 'sessions', '2026', '12', '30', `rollout-2026-12-30T12-00-00-${SESSION_ID}.jsonl`),
    content: { lines: [
      { timestamp: AT, type: 'session_meta', payload: { id: SESSION_ID } },
      { timestamp: AT, type: 'event_msg', payload: { type: 'user_message', message: 'fix the login page' } },
    ] },
    sent: 'fix the login page',
  },
  acp,
  opencode: acp,
  grok: acp,
  antigravity: acp,
  'kimi-code': {
    file: (_agentDir, cwd) => kimiWirePath(join(home, '.kimi-code'), cwd, 'session_1'),
    content: { fixture: join(FIXTURES, 'kimi/wire.jsonl') },
    sent: 'Read the file sample.txt in this directory using your file read tool and tell me what it says.',
  },
  muse: {
    file: (agentDir) => join(agentDir, 'muse-data', 'muse', 'sessions', '2026', '12', '30', SESSION_ID, 'session.jsonl'),
    content: { fixture: join(FIXTURES, 'muse/echo-session.jsonl') },
    sent: 'Muse integration echo fixture',
  },
  'prime-agent': {
    file: (agentDir) => join(agentDir, 'prime-sessions', 'session.jsonl'),
    content: { fixture: join(FIXTURES, 'prime-agent/session.jsonl') },
    sent: 'Count the files in the repo.',
    pointer: (agentDir, file) => writeFileSync(join(agentDir, 'prime-agent-session-file'), file),
  },
};

function conversation(harness: RuntimeName) {
  const cwd = join(home, 'project');
  mkdirSync(cwd, { recursive: true });
  return createConversation({ name: 'fresh', tmuxSession: 'conv-fresh', cwd, harness, claudeSessionId: SESSION_ID });
}

function writeTranscript(harness: RuntimeName, content = SAMPLES[harness].content): string {
  const sample = SAMPLES[harness];
  const agentDir = join(home, '.overdeck', 'agents', 'conv-fresh');
  const file = sample.file(agentDir, join(home, 'project'));
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  if ('fixture' in content) copyFileSync(content.fixture, file);
  else writeFileSync(file, content.lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  sample.pointer?.(agentDir, file);
  return file;
}

it('knows every agent', () => {
  expect(Object.keys(SAMPLES).sort()).toEqual([...KNOWN_HARNESSES].sort());
});

describe.each(Object.keys(SAMPLES) as RuntimeName[])('%s', (harness) => {
  it('says delivered for its own transcript', async () => {
    const conv = conversation(harness);
    writeTranscript(harness);
    expect(await readKeptStartEvidence(conv, [SAMPLES[harness].sent])).toBe('delivered');
  });

  it('says unknown when only another message is there', async () => {
    const conv = conversation(harness);
    writeTranscript(harness);
    expect(await readKeptStartEvidence(conv, ['something else'])).toBe('unknown');
  });

  it('says absent without a transcript', async () => {
    expect(await readKeptStartEvidence(conversation(harness), ['anything'])).toBe('absent');
  });
});

describe('a transcript that is hard to read', () => {
  it('says unknown when it cannot be read', async () => {
    const conv = conversation('claude-code');
    mkdirSync(sessionFilePath(conv.cwd, SESSION_ID), { recursive: true });
    expect(await readKeptStartEvidence(conv, ['anything'])).toBe('unknown');
  });

  it('says unknown, not absent, when the only file is one of another agent', async () => {
    const conv = conversation('pi');
    const file = sessionFilePath(conv.cwd, SESSION_ID);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ type: 'summary', summary: 'no user row' })}\n`);
    expect(await readKeptStartEvidence(conv, ['list the files'])).toBe('unknown');
  });

  it('reads the transcript in a home with another name, as a second dashboard has', async () => {
    process.env.OVERDECK_HOME = join(home, 'peer');
    const conv = conversation('pi');
    const file = SAMPLES.pi.file(join(home, 'peer', 'agents', 'conv-fresh'), conv.cwd);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(PARSER_FIXTURES, 'pi-conversation-parser.fixture.jsonl'), file);
    expect(await readKeptStartEvidence(conv, ['list the files'])).toBe('delivered');
  });

  it('finds the first message of a transcript that is longer than the parsed end', async () => {
    const conv = conversation('claude-code');
    const file = writeTranscript('claude-code');
    const filler = 'x'.repeat(200_000);
    for (let part = 0; part < 60; part += 1) {
      appendFileSync(file, `${JSON.stringify({ type: 'assistant', uuid: `a-${part}`, timestamp: AT, message: { role: 'assistant', id: `m-${part}`, content: [{ type: 'text', text: filler }] } })}\n`);
    }
    expect(await readKeptStartEvidence(conv, ['fix the login page'])).toBe('delivered');
  });
});

describe('evidenceInMessages', () => {
  const envelope = (task: string) => `<overdeck-managed-context version="1">\nrules\n</overdeck-managed-context>\n${task}`;

  it.each([
    ['the same text', ['fix it'], ['fix it'], 'delivered'],
    ['other white space', ['fix it\r\n\r\nand  test'], ['fix it\n\nand test\n'], 'delivered'],
    ['the stored form', ['look at a.png'], ['@a.png', 'look at a.png'], 'delivered'],
    ['the task in the envelope of Kimi Code', [envelope('<overdeck-user-task>\nfix it\n</overdeck-user-task>')], ['fix it'], 'delivered'],
    ['only the context of Kimi Code', [envelope('')], ['fix it'], 'absent'],
    ['no message', [], ['fix it'], 'absent'],
    ['a part of the text', ['fix'], ['fix it'], 'unknown'],
    ['more than the text', ['fix it now'], ['fix it'], 'unknown'],
  ])('%s', (_case, rows, sent, expected) => {
    expect(evidenceInMessages(rows.map(userRow), sent)).toBe(expected);
  });

  it('ignores the rows that Overdeck and the agent wrote', () => {
    expect(evidenceInMessages([
      { ...userRow('fix it'), role: 'assistant' },
      { ...userRow('a reminder'), kind: 'system' },
    ], ['fix it'])).toBe('absent');
  });
});

describe('a conversation without a transcript', () => {
  it('has lost nothing while it waits for its first start, also with a title from its message', () => {
    const conv = createConversation({ name: 'fresh', tmuxSession: 'conv-fresh', cwd: home, title: 'Fix the login page', titleSource: 'auto' });
    expect(conversationTranscriptMissing({ ...conv, awaitingStart: 'waiting' }, false, null)).toBe(false);
    expect(conversationTranscriptMissing({ ...conv, awaitingStart: null }, false, null)).toBe(true);
  });
});
