/** PAN-6022 WI-12: Bash-only turn attribution with a sibling editor. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { userTurns, type ConversationChanges, type WorkLogEntry } from '@overdeck/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const saved = {
    OVERDECK_HOME: process.env.OVERDECK_HOME,
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  const overdeckHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6022-shell-home-'));
  process.env.OVERDECK_HOME = overdeckHome;
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((segment) => !segment.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  return { saved, overdeckHome };
});

import {
  getConversationChanges,
  resetConversationChangesCachesForTests,
  type ConversationChangesDependencies,
} from '../../../../src/lib/overdeck/conversation-changes.js';
import { __resetRepoStateForTests } from '../../../../src/lib/overdeck/conversation-change-repo-state.js';
import { resetTurnEvidenceCacheForTests } from '../../../../src/lib/overdeck/conversation-turn-evidence.js';
import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';
import { createConversation, listConversations } from '../../../../src/lib/overdeck/conversations.js';
import { closeOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import { captureTurnSnapshot, resetTurnSnapshotState } from '../../../../src/lib/conversations/turn-snapshots.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'shell-edits', GIT_AUTHOR_EMAIL: 'shell-edits@example.test',
  GIT_COMMITTER_NAME: 'shell-edits', GIT_COMMITTER_EMAIL: 'shell-edits@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

let root: string;
let counter = 0;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function addedLines(prefix: string): string {
  return Array.from({ length: 20 }, (_, index) => `${prefix} ${index + 1}`).join('\n') + '\n';
}

interface Fixture {
  nameA: string;
  nameB: string;
  parseA: ConversationDiffParseResult;
  parseB: ConversationDiffParseResult;
  deps: ConversationChangesDependencies;
}

async function fixture(withEnd: boolean): Promise<Fixture> {
  counter += 1;
  const repo = join(root, `repo-${counter}`);
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  git(repo, ['init', '--quiet', '-b', 'main']);
  const tasksBefore = 'remove one\nremove two\nkeep one\nkeep two\n';
  const cliBefore = 'cli one\ncli two\n';
  const testBefore = 'test one\ntest two\n';
  writeFileSync(join(repo, 'src/tasks.js'), tasksBefore);
  writeFileSync(join(repo, 'src/cli.js'), cliBefore);
  writeFileSync(join(repo, 'test/tasks.test.js'), testBefore);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '--quiet', '-m', 'base']);

  const nameA = `shell-a-${counter}`;
  const nameB = `shell-b-${counter}`;
  const sessionA = `conv-${nameA}`;
  const sessionB = `conv-${nameB}`;
  createConversation({ name: nameA, tmuxSession: sessionA, cwd: repo });
  createConversation({ name: nameB, tmuxSession: sessionB, cwd: repo });

  const beginMs = Date.parse('2026-12-06T12:00:00Z') + counter * 60_000;
  const siblingLine = 'sibling line\n';
  writeFileSync(join(repo, 'src/cli.js'), cliBefore + siblingLine);
  const siblingEdit: WorkLogEntry = {
    id: 'edit-b',
    createdAt: iso(beginMs - 10_000),
    label: 'Edit',
    toolTitle: 'Edit',
    tone: 'tool',
    toolInput: { file_path: join(repo, 'src/cli.js'), old_string: cliBefore, new_string: cliBefore + siblingLine },
  };
  const parseB: ConversationDiffParseResult = {
    messages: [
      { role: 'user', id: `u-b-${counter}`, createdAt: iso(beginMs - 20_000) },
      { role: 'assistant', id: `a-b-${counter}`, createdAt: iso(beginMs - 9_000) },
    ],
    workLog: [siblingEdit],
    fileEditsByAssistantId: new Map([[`a-b-${counter}`, [{ filePath: join(repo, 'src/cli.js') }]]]),
  };

  await captureTurnSnapshot({ cwd: repo, tmuxSession: sessionA }, 'begin', {}, { now: () => beginMs });
  writeFileSync(join(repo, 'src/tasks.js'), `keep one\nkeep two\n${addedLines('task')}`);
  writeFileSync(join(repo, 'src/cli.js'), `${cliBefore}${siblingLine}${addedLines('cli')}`);
  writeFileSync(join(repo, 'test/tasks.test.js'), `${testBefore}${addedLines('test')}`);
  if (withEnd) {
    await captureTurnSnapshot({ cwd: repo, tmuxSession: sessionA }, 'end', {}, { now: () => beginMs + 5_000 });
  }

  const assistantA = `a-a-${counter}`;
  const parseA: ConversationDiffParseResult = {
    messages: [
      { role: 'user', id: `u-a-${counter}`, createdAt: iso(beginMs + 500) },
      { role: 'assistant', id: assistantA, createdAt: iso(beginMs + 3_000), completedAt: iso(beginMs + 4_000) },
    ],
    workLog: [{
      id: 'bash-a',
      createdAt: iso(beginMs + 2_000),
      label: 'Bash',
      toolTitle: 'Bash',
      tone: 'tool',
      toolInput: {
        command: "python3 - <<'EOF'\n# rewrite src/tasks.js, src/cli.js and test/tasks.test.js\nEOF",
      },
    }],
    fileEditsByAssistantId: new Map(),
  };

  const transcripts = new Map<string, string>([
    [nameA, join(root, `${nameA}.jsonl`)],
    [nameB, join(root, `${nameB}.jsonl`)],
  ]);
  for (const path of transcripts.values()) writeFileSync(path, '{}\n');
  const parses = new Map<string, ConversationDiffParseResult>([
    [transcripts.get(nameA)!, parseA],
    [transcripts.get(nameB)!, parseB],
  ]);
  const deps: ConversationChangesDependencies = {
    resolveSessionFile: async (conv) => transcripts.get(conv.name) ?? null,
    getCachedMessages: async (file) => parses.get(file)!,
    peekCachedMessages: (file) => parses.get(file) ?? null,
    listConversations,
    now: Date.now,
  };
  return { nameA, nameB, parseA, parseB, deps };
}

function body(result: { status: number; body: unknown }): ConversationChanges {
  expect(result.status).toBe(200);
  return result.body as ConversationChanges;
}

function emittedTurnIds(changes: ConversationChanges): string[] {
  return [
    ...changes.uncommitted.flatMap((file) => file.turnIds),
    ...changes.commits.flatMap((commit) => commit.turnId ? [commit.turnId] : []),
  ];
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6022-shell-edits-'));
});

afterAll(() => {
  closeOverdeckDatabase();
  for (const [key, value] of Object.entries(isolated.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(isolated.overdeckHome, { recursive: true, force: true });
});

beforeEach(() => {
  resetConversationChangesCachesForTests();
  resetTurnEvidenceCacheForTests();
  resetTurnSnapshotState();
  __resetRepoStateForTests();
});

describe('Bash-only conversation changes', () => {
  it('attributes all three shell-written files to A while B keeps only its earlier line', async () => {
    const f = await fixture(true);
    const changesA = body(await getConversationChanges(f.nameA, { scope: 'conversation' }, f.deps));
    expect(changesA.uncommitted.map((file) => file.path)).toEqual(['src/cli.js', 'src/tasks.js', 'test/tasks.test.js']);
    expect(changesA.totals.files).toBe(3);
    expect(changesA.totals.uncommittedFiles).toBe(3);
    expect(changesA.uncommitted.every((file) => file.turnIds.length === 1 && file.turnIds[0] === f.parseA.messages[1]!.id)).toBe(true);

    const turns = userTurns(f.parseA.messages);
    expect(turns).toHaveLength(1);
    const assistantIds = new Set(turns[0]!.assistantIds);
    expect(changesA.uncommitted.filter((file) => file.turnIds.some((id) => assistantIds.has(id)))).toHaveLength(3);

    const changesB = body(await getConversationChanges(f.nameB, { scope: 'conversation' }, f.deps));
    expect(changesB.uncommitted).toMatchObject([{
      path: 'src/cli.js', additions: 1, otherLines: 20,
    }]);
    expect(changesB.uncommitted.map((file) => file.path)).not.toContain('src/tasks.js');
    expect(changesB.uncommitted.map((file) => file.path)).not.toContain('test/tasks.test.js');

    const assistantA = new Set(f.parseA.messages.filter((message) => message.role === 'assistant').map((message) => message.id));
    const assistantB = new Set(f.parseB.messages.filter((message) => message.role === 'assistant').map((message) => message.id));
    expect(emittedTurnIds(changesA).every((id) => assistantA.has(id))).toBe(true);
    expect(emittedTurnIds(changesB).every((id) => assistantB.has(id))).toBe(true);
  });

  it('attributes nothing without a strict end snapshot', async () => {
    const f = await fixture(false);
    const changesA = body(await getConversationChanges(f.nameA, { scope: 'conversation' }, f.deps));
    expect(changesA.uncommitted).toEqual([]);
  });
});
