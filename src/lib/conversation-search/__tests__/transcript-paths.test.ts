import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getCachedMessages, isClaudeSessionFile } from '../../overdeck/conversation-reads.js';
import { sessionIdFromPath, transcriptKindOfPath } from '../transcript-paths.js';
import { fixtureUuid, TRANSCRIPT_FIXTURES, TRANSCRIPT_KINDS, writeTranscript } from './transcript-fixtures.js';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pan-transcript-paths-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe('transcriptKindOfPath', () => {
  it.each(TRANSCRIPT_KINDS)('names %s from the path, as the chat view does', async (kind) => {
    const { user, answer } = TRANSCRIPT_FIXTURES[kind];
    const path = writeTranscript(kind, home, 'conv-one', user('a question') + answer('the whole answer'));

    expect(transcriptKindOfPath(path)).toBe(kind);
    expect(isClaudeSessionFile(path)).toBe(kind === 'claude-jsonl');
    // Only the parser of the same kind reads both messages.
    const { messages } = await getCachedMessages(path, false);
    expect(messages.map((message) => [message.role, message.text])).toEqual([['user', 'a question'], ['assistant', 'the whole answer']]);
  });

  it('knows the user\'s own Pi and Oh My Pi folders and the root file of a work agent', () => {
    const file = '2026-09-03T11-21-57-923Z_01a06701.jsonl';
    expect(transcriptKindOfPath(`/home/u/.pi/agent/sessions/--p--/${file}`)).toBe('ohmypi-jsonl');
    expect(transcriptKindOfPath(`/home/u/.omp/agent/sessions/-p/${file}`)).toBe('ohmypi-jsonl');
    expect(transcriptKindOfPath(`/data/other-home/agents/agent-pan-1/${file}`)).toBe('ohmypi-jsonl');
  });

  it('takes every other path for a Claude transcript', () => {
    for (const path of ['/tmp/x/session-a.jsonl', '/home/u/.claude/projects/-p/3f2b/subagents/agent-a_b.jsonl', '/home/u/.overdeck/agents/a/activity.jsonl']) {
      expect(transcriptKindOfPath(path)).toBe('claude-jsonl');
    }
  });
});

describe('sessionIdFromPath', () => {
  it('takes the id from the folder where the harness gives every file the same name', () => {
    const id = (kind: (typeof TRANSCRIPT_KINDS)[number]) => sessionIdFromPath(TRANSCRIPT_FIXTURES[kind].path(home, 'conv-one'));
    const uuid = fixtureUuid('conv-one');
    expect(id('acp-jsonl')).toBe('acp-conv-one');
    expect(id('kimi-wire-jsonl')).toBe(`session_${uuid}`);
    expect(id('muse-jsonl')).toBe(uuid);
    expect(id('claude-jsonl')).toBe(uuid);
    expect(id('prime-agent-jsonl')).toBe(uuid);
    expect(id('codex-rollout-jsonl')).toBe(`rollout-2026-12-29T10-00-00-${uuid}`);
    expect(id('ohmypi-jsonl')).toBe(`2026-12-29T10-00-00-000Z_${uuid}`);
  });

  it('separates the runs that Pi sessions start, whose file names repeat', () => {
    const root = '/home/u/.pi/agent/sessions/--p--';
    expect(sessionIdFromPath(`${root}/2026-09-03T11-21-57-923Z_aa/773e/run-0/session.jsonl`)).toBe('2026-09-03T11-21-57-923Z_aa-773e-run-0-session');
    expect(sessionIdFromPath(`${root}/2026-09-03T11-21-57-923Z_aa/7be8/run-0/session.jsonl`)).toBe('2026-09-03T11-21-57-923Z_aa-7be8-run-0-session');
    expect(sessionIdFromPath('/h/agents/conv-1/sessions/2026-08-23T08-39-54-913Z_bb/Builder.jsonl')).toBe('2026-08-23T08-39-54-913Z_bb-Builder');
  });
});
