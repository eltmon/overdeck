/** PAN-7712 WI-2: the pass that wakes a settled thread when a message starts work there. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createConversation } from '../conversations.js';
import { runConversationSettlePass, type SettlePassDeps } from '../conversation-settle-pass.js';
import { getConversationTriage, listIdleClocks, settleConversation, unsettleConversation, type SettleReason } from '../conversation-triage-store.js';
import { onSettleChanged } from '../conversation-wake.js';
import { closeOverdeckDatabase } from '../infra.js';
import { recordMessageOrigin } from '../message-origins.js';
import { getCachedMessages } from '../conversation-reads.js';
import { endRow, toolRow, userRow, writeTranscript } from './transcript-fixtures.js';

const SETTLED_AT = Date.parse('2026-12-27T18:46:42.000Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const NOW = SETTLED_AT + 20 * MINUTE;
let home: string;
let live: Set<string>;
let working: Set<string>;
let deps: SettlePassDeps;

const create = (name: string, parentName?: string) => {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: home, harness: 'claude-code', ...(parentName ? { parentName } : {}) });
  live.add(`conv-${name}`);
};
const transcript = (name: string, rows: readonly object[], modifiedAt = NOW - SECOND) => writeTranscript(join(home, `${name}.jsonl`), rows, modifiedAt);
const notice = (session: string, text: string, now: number) => recordMessageOrigin({ session, text, origin: 'system', sender: null, now });
const settledAt = (name: string) => getConversationTriage(name)?.settledAt ?? null;
/** A notice after the settle whose turn took `seconds`. */
const noticeTurn = (name: string, seconds: number) => {
  notice(`conv-${name}`, 'CI is red', SETTLED_AT + SECOND);
  transcript(name, [userRow(SETTLED_AT + SECOND, 'CI is red'), toolRow(SETTLED_AT + 9 * SECOND), endRow(SETTLED_AT + SECOND + seconds * SECOND)]);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7712-pass-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  live = new Set();
  working = new Set();
  deps = {
    now: () => NOW,
    listLiveSessions: async () => live,
    resolveTranscript: async (conv) => join(home, `${conv.name}.jsonl`),
    isWorking: async (conv) => working.has(conv.name),
    hasOpenWork: async () => false,
    listOpenWorkerParents: async () => new Set(),
    listWaitingNames: async () => new Set(),
    readTranscript: vi.fn(getCachedMessages),
    looks: new Map(),
    log: vi.fn(),
  };
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('runConversationSettlePass wakes', () => {
  it.each<SettleReason>(['merge', 'manual', 'idle'])('a thread settled by %s when a message started work there', async (reason) => {
    create('lead');
    settleConversation('lead', reason, SETTLED_AT);
    noticeTurn('lead', 120);
    const listener = vi.fn();
    const stop = onSettleChanged(listener);

    expect((await runConversationSettlePass(deps)).woken).toEqual(['lead']);
    stop();

    expect(settledAt('lead')).toBeNull();
    expect(listIdleClocks().get('lead')?.idleResetAtMs).toBe(NOW);
    expect(listener).toHaveBeenCalledWith(['lead']);
  });

  it('not for a notice whose turn ended after 119 s', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    noticeTurn('lead', 119);
    expect((await runConversationSettlePass(deps)).woken).toEqual([]);
    expect(settledAt('lead')).not.toBeNull();
  });

  it('the root when its successor got text in the terminal', async () => {
    create('lead');
    create('successor', 'lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    transcript('lead', [], SETTLED_AT - MINUTE);
    transcript('successor', [userRow(SETTLED_AT + MINUTE, 'also fix the docs')]);
    expect((await runConversationSettlePass(deps)).woken).toEqual(['lead']);
  });

  it('not a conversation settled by hand while a turn runs on, nor for a message sent before that', async () => {
    create('lead');
    settleConversation('lead', 'manual', SETTLED_AT);
    working.add('lead');
    notice('conv-lead', 'queued before the settle', SETTLED_AT - SECOND);
    transcript('lead', [
      userRow(SETTLED_AT - MINUTE, 'build it'), toolRow(SETTLED_AT - 30 * SECOND),
      userRow(SETTLED_AT + MINUTE, 'queued before the settle'), toolRow(SETTLED_AT + 10 * MINUTE),
    ]);
    expect((await runConversationSettlePass(deps)).woken).toEqual([]);
  });

  it('not a thread without a live member, and never opens its transcript', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    noticeTurn('lead', 300);
    live.clear();
    expect((await runConversationSettlePass(deps)).woken).toEqual([]);
    expect(deps.readTranscript).not.toHaveBeenCalled();
  });
});

describe('runConversationSettlePass', () => {
  it('opens no transcript that is older than the settle', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    transcript('lead', [userRow(SETTLED_AT - MINUTE, 'build it')], SETTLED_AT - SECOND);
    await runConversationSettlePass(deps);
    expect(deps.readTranscript).not.toHaveBeenCalled();
  });

  it('opens an unchanged transcript of an idle member once, and again after a new settle', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    noticeTurn('lead', 60);
    await runConversationSettlePass(deps);
    await runConversationSettlePass(deps);
    expect(deps.readTranscript).toHaveBeenCalledTimes(1);

    unsettleConversation('lead', SETTLED_AT + 1);
    settleConversation('lead', 'manual', SETTLED_AT + 2);
    await runConversationSettlePass(deps);
    expect(deps.readTranscript).toHaveBeenCalledTimes(2);
  });

  it('looks again at an unchanged transcript while the member works, because its turn grows', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    working.add('lead');
    notice('conv-lead', 'CI is red', SETTLED_AT + SECOND);
    transcript('lead', [userRow(SETTLED_AT + SECOND, 'CI is red')]);
    expect((await runConversationSettlePass({ ...deps, now: () => SETTLED_AT + 30 * SECOND })).woken).toEqual([]);
    expect((await runConversationSettlePass({ ...deps, now: () => SETTLED_AT + 121 * SECOND })).woken).toEqual(['lead']);
  });

  it('gives the same answer after a restart', async () => {
    for (const [name, seconds] of [['worked', 300], ['noticed', 5]] as const) {
      create(name);
      settleConversation(name, 'merge', SETTLED_AT);
      noticeTurn(name, seconds);
    }
    const before = await runConversationSettlePass(deps);
    settleConversation('worked', 'merge', SETTLED_AT);
    const after = await runConversationSettlePass({ ...deps, looks: new Map() });
    expect(before.woken).toEqual(['worked']);
    expect(after).toEqual(before);
  });

  it('changes nothing when liveness is unknown', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    noticeTurn('lead', 300);
    expect((await runConversationSettlePass({ ...deps, listLiveSessions: async () => null })).woken).toEqual([]);
    expect(settledAt('lead')).not.toBeNull();
  });

  it('changes nothing in a thread whose transcript cannot be read, asks again, and still serves the others', async () => {
    for (const name of ['broken', 'fine']) {
      create(name);
      settleConversation(name, 'merge', SETTLED_AT);
      noticeTurn(name, 300);
    }
    const readTranscript: SettlePassDeps['readTranscript'] = (file, specialist) =>
      file.endsWith('broken.jsonl') ? Promise.reject(new Error('EIO')) : getCachedMessages(file, specialist);
    expect((await runConversationSettlePass({ ...deps, readTranscript })).woken).toEqual(['fine']);
    expect(settledAt('broken')).not.toBeNull();
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('EIO'));

    expect((await runConversationSettlePass(deps)).woken).toEqual(['broken']);
  });

  it('asks a transcript whose read part starts too late once, says so once, and changes nothing', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    noticeTurn('lead', 300);
    const readTranscript = vi.fn(async () => ({ messages: [], workLog: [], historyStartOffset: 4_096 }) as never);
    for (let i = 0; i < 2; i++) expect((await runConversationSettlePass({ ...deps, readTranscript })).woken).toEqual([]);
    expect(readTranscript).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('starts after'));
  });

  it('leaves a settle that was written while it looked', async () => {
    create('lead');
    settleConversation('lead', 'merge', SETTLED_AT);
    noticeTurn('lead', 300);
    const isWorking = async () => {
      unsettleConversation('lead', NOW);
      settleConversation('lead', 'manual', NOW);
      return false;
    };
    expect((await runConversationSettlePass({ ...deps, isWorking })).woken).toEqual([]);
    expect(getConversationTriage('lead')?.settleReason).toBe('manual');
  });
});
