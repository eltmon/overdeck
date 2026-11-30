import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseConversationMessages } from '../parser.js';

// Real dfai record (PAN-5690 evidence)
const DFAI_RECORD =
  '<command-message>pan-consolidate-conversations</command-message>\n<command-name>/pan-consolidate-conversations</command-name>\n<command-args>And then recontinue the stream and dfai fort 3d gauntlet loop, but make it so that its the last gauntlet loop (as they finish dont start new ones)</command-args>';
const DFAI_EXPECTED =
  '/pan-consolidate-conversations And then recontinue the stream and dfai fort 3d gauntlet loop, but make it so that its the last gauntlet loop (as they finish dont start new ones)';

const SKILL_BODY =
  'Base directory for this skill: /home/eltmon/.claude/skills/pan-consolidate-conversations\n\nARGUMENTS: And then recontinue the stream and dfai fort 3d gauntlet loop, but make it so that its the last gauntlet loop (as they finish dont start new ones)';

const NO_ARGS_RECORD =
  '<command-message>pan-consolidate-conversations</command-message>\n<command-name>/pan-consolidate-conversations</command-name>';

const MULTILINE_ARGS_RECORD =
  '<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>line one\nline two</command-args>';

const LOGIN_RECORD =
  '<command-name>/login</command-name>\n            <command-message>login</command-message>\n            <command-args></command-args>';

const BARE_COMPACT_RECORD = '<command-name>/compact</command-name>';

let testDir: string;

afterEach(() => {
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

function makeTestDir(): string {
  testDir = mkdtempSync(join(tmpdir(), 'overdeck-parser-slash-commands-'));
  return testDir;
}

function userStringLine(text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: text },
    timestamp: '2026-01-01T00:00:00.000Z',
    uuid: `u-${Math.random().toString(36).slice(2)}`,
    ...extra,
  });
}

function userArrayLine(text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    timestamp: '2026-01-01T00:00:00.000Z',
    uuid: `u-${Math.random().toString(36).slice(2)}`,
    ...extra,
  });
}

function userMetaArrayLine(text: string): string {
  return JSON.stringify({
    type: 'user',
    isMeta: true,
    message: { role: 'user', content: [{ type: 'text', text }] },
    timestamp: '2026-01-01T00:00:01.000Z',
    uuid: `u-${Math.random().toString(36).slice(2)}`,
  });
}

describe('parseConversationMessages — slash commands (PAN-5690)', () => {
  it('renders the real dfai skill-form record followed by its skill body as one normalised user message', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userStringLine(DFAI_RECORD)}\n${userMetaArrayLine(SKILL_BODY)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].text).toBe(DFAI_EXPECTED);
  });

  it('renders the skill-form record without an args tag', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userStringLine(NO_ARGS_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].text).toBe('/pan-consolidate-conversations');
  });

  it('keeps the newline in multi-line args', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userStringLine(MULTILINE_ARGS_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].text).toBe('/loop line one\nline two');
  });

  it('renders the built-in /login record and hides the following local-command-stdout record', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    const stdout = userStringLine('<local-command-stdout>Login successful</local-command-stdout>');
    writeFileSync(file, `${userStringLine(LOGIN_RECORD)}\n${stdout}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].text).toBe('/login');
  });

  it('marks a built-in command as localCommand so it does not read as an open prompt (PAN-5690 review: D4 amendment)', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userStringLine(LOGIN_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages[0].localCommand).toBe(true);
  });

  it('marks a built-in command carried in an array text block as localCommand', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userArrayLine(LOGIN_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages[0].localCommand).toBe(true);
  });

  it('does not mark a skill-form command as localCommand — it runs a real model turn', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userStringLine(DFAI_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages[0].localCommand).toBeUndefined();
  });

  it('hides a scheduled fire carrying the same record text', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(
      file,
      `${userStringLine(DFAI_RECORD, { scheduledTaskId: 't1', scheduledFireId: 'f1' })}\n`,
    );

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(0);
  });

  it('hides a bare command-name record with no command-message', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userStringLine(BARE_COMPACT_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(0);
  });

  it('renders an array-content text block record as one normalised user message', async () => {
    const dir = makeTestDir();
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${userArrayLine(DFAI_RECORD)}\n`);

    const result = await parseConversationMessages(file, 0);

    const userMessages = result.messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].text).toBe(DFAI_EXPECTED);
  });
});
