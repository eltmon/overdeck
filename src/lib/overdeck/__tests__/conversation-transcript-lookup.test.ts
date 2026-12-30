import { rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The database module reads OVERDECK_HOME when it loads, so the home exists before the imports.
const home = vi.hoisted(() => {
  const dir = process.getBuiltinModule('node:fs').mkdtempSync(`${process.getBuiltinModule('node:os').tmpdir()}/pan-transcript-lookup-`);
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = `${dir}/.overdeck`;
  return dir;
});

import { TRANSCRIPT_FIXTURES, writeTranscript } from '../../conversation-search/__tests__/transcript-fixtures.js';
import { sessionIdFromPath } from '../../conversation-search/transcript-paths.js';
import { kimiWirePath } from '../../runtimes/storage/kimi-code.js';
import { resolveConversationsForTranscripts } from '../conversation-transcript-lookup.js';
import { createConversation } from '../conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';

const ref = (filePath: string) => ({ sessionId: sessionIdFromPath(filePath), parentSessionId: null, filePath });
const codexPath = (folder: string) => TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].path(home, folder);
const namesOf = async (...refs: Array<Parameters<typeof resolveConversationsForTranscripts>[0][number]>) => {
  const rows = await resolveConversationsForTranscripts(refs);
  return refs.map(({ sessionId, parentSessionId }) => rows.get(parentSessionId ?? sessionId)?.name ?? null);
};

const setRow = (name: string, column: 'created_at' | 'cleared_to_conv_id', value: number | string): void => {
  getOverdeckDatabase().prepare(`UPDATE conversations SET ${column} = ? WHERE name = ?`).run(value, name);
};

beforeAll(() => { mkdirSync(join(home, '.overdeck'), { recursive: true }); });
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(home, { recursive: true, force: true });
});

describe('resolveConversationsForTranscripts (PAN-2649)', () => {
  it('returns nothing for no transcripts', async () => {
    expect(await resolveConversationsForTranscripts([])).toEqual(new Map());
  });

  it('finds the conversation by the agent folder; of two rows after a clear, the one in use, then the newest', async () => {
    createConversation({ name: 'cleared', tmuxSession: 'conv-shared', cwd: home, harness: 'codex' });
    createConversation({ name: 'in-use', tmuxSession: 'conv-shared', cwd: home, harness: 'codex' });
    const { id } = getOverdeckDatabase().prepare('SELECT id FROM conversations WHERE name = ?').get('in-use') as { id: string };
    setRow('cleared', 'cleared_to_conv_id', id);
    setRow('cleared', 'created_at', 2_000);
    setRow('in-use', 'created_at', 1_000);
    expect(await namesOf(ref(codexPath('conv-shared')))).toEqual(['in-use']);

    createConversation({ name: 'newest', tmuxSession: 'conv-shared', cwd: home, harness: 'codex' });
    setRow('newest', 'created_at', 3_000);
    expect(await namesOf(ref(codexPath('conv-shared')), ref(codexPath('conv-of-nobody')))).toEqual(['newest', null]);
  });

  it('finds a Claude conversation by its session id, also for a subagent and for a hit without a path', async () => {
    const id = '3f2b1a4c-5d6e-4f70-8a91-b2c3d4e5f607';
    createConversation({ name: 'claude-talk', tmuxSession: 'conv-claude', cwd: home, claudeSessionId: id });
    expect(await namesOf({ sessionId: id }, { sessionId: 'agent-1', parentSessionId: id, filePath: `/p/${id}/subagents/agent-1.jsonl` })).toEqual(['claude-talk', 'claude-talk']);
  });

  it('finds a Kimi conversation by its working directory and its own session', async () => {
    const paths = ['first', 'second'].map((name) => writeTranscript('kimi-wire-jsonl', home, name, ''));
    const cwd = '/home/someone/Projects/example';
    ['first', 'second'].forEach((name, index) => {
      createConversation({ name: `kimi-${name}`, tmuxSession: `conv-kimi-${name}`, cwd, harness: 'kimi-code' });
      const dir = join(home, '.overdeck', 'agents', `conv-kimi-${name}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'kimi-session-id'), sessionIdFromPath(paths[index]!));
    });
    const elsewhere = kimiWirePath(join(home, '.kimi-code'), '/home/someone/other', 'session_x');
    expect(await namesOf(ref(paths[0]!), ref(paths[1]!), ref(elsewhere))).toEqual(['kimi-first', 'kimi-second', null]);

    // Without its own transcript a conversation shows the newest one of the folder, but does not own it.
    rmSync(paths[1]!);
    setRow('kimi-second', 'created_at', Date.now() + 60_000);
    expect(await namesOf(ref(paths[0]!))).toEqual(['kimi-first']);

    // A conversation that recorded no session owns the newest transcript only when nobody else does.
    createConversation({ name: 'kimi-old', tmuxSession: 'conv-kimi-old', cwd, harness: 'kimi-code' });
    setRow('kimi-old', 'created_at', Date.now() + 120_000);
    expect(await namesOf(ref(paths[0]!))).toEqual(['kimi-first']);
    const unrecorded = writeTranscript('kimi-wire-jsonl', home, 'third', '');
    utimesSync(unrecorded, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    expect(await namesOf(ref(paths[0]!), ref(unrecorded))).toEqual(['kimi-first', 'kimi-old']);

    // A replaced conversation keeps its row but has no terminal session.
    getOverdeckDatabase().prepare('UPDATE conversations SET tmux_session = NULL WHERE name = ?').run('kimi-second');
    expect(await namesOf(ref(paths[0]!))).toEqual(['kimi-first']);
  });
});
