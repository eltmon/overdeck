/** PAN-7712 WI-2: did somebody write in a conversation, and did it start work? */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PullRequestSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { watchWake } from '../../../dashboard/server/services/pull-request-watch-notifier.js';
import { isFinishNotice, operatorNeverWrote, wroteSince, type WroteOptions } from '../conversation-wrote.js';
import { closeOverdeckDatabase } from '../infra.js';
import { recordMessageOrigin } from '../message-origins.js';
import type { PullRequestWatch } from '../pull-request-watches.js';
import { endRow, taskNotificationRow, toolRow, userRow, writeTranscript } from './transcript-fixtures.js';

const SINCE = Date.parse('2026-12-27T18:46:42.000Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const SESSION = 'conv-lead';
let home: string;
let files = 0;

const watch: PullRequestWatch = {
  id: 'w1', agentId: SESSION, agentKind: 'conversation', host: 'github.com', repository: 'eltmon/overdeck', number: 7693,
  url: 'https://github.com/eltmon/overdeck/pull/7693', createdAt: '2026-12-27T12:00:00.000Z', wakes: 0, quietWakes: 0,
  last: { state: 'open', checks: 'pending', reviewState: 'none', mergeable: null },
};
const snapshot = (overrides: Partial<PullRequestSnapshot>): PullRequestSnapshot => ({
  state: 'open', isDraft: false, title: 'title', headBranch: null, baseBranch: null, reviewState: 'none', checks: 'pending', mergeable: null,
  additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null, mergedAt: null, closedAt: null,
  syncedAt: '2026-12-27T18:46:42.000Z', ...overrides,
});
const noticeOf = (overrides: Partial<PullRequestSnapshot>): string => watchWake(watch, snapshot(overrides)).text!;
const MERGE_NOTICE = noticeOf({ state: 'merged' });

const sent = (text: string, origin: 'typed' | 'agent' | 'system' | 'handoff', now: number) =>
  recordMessageOrigin({ session: SESSION, text, origin, sender: null, now });

/** What `wroteSince` says of a Claude transcript with these rows. */
function ask(rows: readonly object[], options: Partial<WroteOptions> = {}) {
  const transcript = writeTranscript(join(home, `${++files}.jsonl`), rows, SINCE + 60 * MINUTE);
  return wroteSince({ session: SESSION, transcript, live: true }, SINCE, { working: false, nowMs: SINCE + 60 * MINUTE, ...options });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7712-wrote-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('a message from a person', () => {
  it('is found in the database without opening the transcript, from the asked millisecond on', async () => {
    const read = vi.fn();
    const member = { session: SESSION, transcript: '/nowhere.jsonl', live: true };
    const options = { working: false, nowMs: SINCE, read };
    sent('look here', 'typed', SINCE);
    expect(await wroteSince(member, SINCE, options)).toBe('person');
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValue({ messages: [], workLog: [] });
    expect(await wroteSince(member, SINCE + 1, options)).toBeNull();
  });

  it('is found in the transcript when it was typed into the terminal, which stores no origin', async () => {
    expect(await ask([userRow(SINCE + 5 * SECOND, 'also fix the docs'), endRow(SINCE + 8 * SECOND)])).toBe('person');
  });

  it('counts from the time it was sent, not from the time the harness took it', async () => {
    sent('one more thing', 'typed', SINCE - 5 * SECOND);
    expect(await ask([userRow(SINCE + 30 * SECOND, 'one more thing'), endRow(SINCE + 10 * MINUTE)])).toBeNull();
  });

  it('is a handoff too', async () => {
    sent('Continue the epic', 'handoff', SINCE + 1);
    expect(await ask([userRow(SINCE + 2, 'Continue the epic')])).toBe('person');
  });
});

describe('a message from an agent or from Overdeck', () => {
  const turn = (text: string, seconds: number) => [userRow(SINCE + SECOND, text), toolRow(SINCE + 30 * SECOND), endRow(SINCE + SECOND + seconds * SECOND)];

  it.each([['system', 119, null], ['system', 120, 'work'], ['agent', 119, null], ['agent', 120, 'work']] as const)(
    'with the origin %s and a turn of %i s gives %s', async (origin, seconds, answer) => {
      sent(MERGE_NOTICE, origin, SINCE + SECOND);
      expect(await ask(turn(MERGE_NOTICE, seconds))).toBe(answer);
    });

  it('lasts until now while the member works', async () => {
    sent('review this', 'agent', SINCE + SECOND);
    const rows = [userRow(SINCE + SECOND, 'review this'), toolRow(SINCE + 3 * SECOND)];
    expect(await ask(rows, { working: true, nowMs: SINCE + SECOND + 119 * SECOND })).toBeNull();
    expect(await ask(rows, { working: true, nowMs: SINCE + SECOND + 120 * SECOND })).toBe('work');
    expect(await ask(rows, { working: false })).toBeNull();
  });

  it('does not get the time of the next message', async () => {
    sent('CI is green', 'system', SINCE + SECOND);
    sent('CI is red', 'system', SINCE + 10 * MINUTE);
    expect(await ask([
      userRow(SINCE + SECOND, 'CI is green'), endRow(SINCE + 5 * SECOND),
      userRow(SINCE + 10 * MINUTE, 'CI is red'), endRow(SINCE + 10 * MINUTE + SECOND),
    ])).toBeNull();
  });

  it('is nobody when Claude Code wrote it itself, whatever the turn does', async () => {
    expect(await ask([taskNotificationRow(SINCE + SECOND), toolRow(SINCE + MINUTE), endRow(SINCE + 20 * MINUTE)])).toBeNull();
  });

  it('does not get the turn of a later task notification, which is no row of the transcript', async () => {
    sent(MERGE_NOTICE, 'system', SINCE + SECOND);
    const rows = [
      userRow(SINCE + SECOND, MERGE_NOTICE), endRow(SINCE + 5 * SECOND),
      taskNotificationRow(SINCE + 10 * MINUTE), toolRow(SINCE + 11 * MINUTE),
    ];
    expect(await ask([...rows, endRow(SINCE + 20 * MINUTE)])).toBeNull();
    expect(await ask(rows, { working: true })).toBeNull();
  });

  it('is nobody when the caller ignores the notice of a finished pull request', async () => {
    sent(MERGE_NOTICE, 'system', SINCE + SECOND);
    expect(await ask(turn(MERGE_NOTICE, 300), { ignore: isFinishNotice })).toBeNull();
    sent('CI is red', 'system', SINCE + SECOND);
    expect(await ask(turn('CI is red', 300), { ignore: isFinishNotice })).toBe('work');
  });
});

describe('a transcript that cannot answer', () => {
  const member = { session: SESSION, transcript: '/window.jsonl', live: true };
  const typedAt = (ms: number) => ({ id: 'u1', role: 'user' as const, text: 'hello', createdAt: new Date(ms).toISOString() });
  const tool = (ms: number) => ({ id: 't1', label: 'Bash', tone: 'tool' as const, createdAt: new Date(ms).toISOString() });
  const window = (messages: object[], workLog: object[]) =>
    ({ working: false, nowMs: SINCE + MINUTE, read: vi.fn(async () => ({ messages, workLog, historyStartOffset: 4_096 })) as never });

  it('is unknown when the window starts after the asked time and shows nothing', async () => {
    expect(await wroteSince(member, SINCE, window([], [tool(SINCE + SECOND)]))).toBe('unknown');
    expect(await wroteSince(member, SINCE, window([], []))).toBe('unknown');
  });

  it('answers when the window reaches back far enough, or shows a message', async () => {
    expect(await wroteSince(member, SINCE, window([], [tool(SINCE)]))).toBeNull();
    expect(await wroteSince(member, SINCE, window([typedAt(SINCE + SECOND)], []))).toBe('person');
  });

  it('throws for a live member without a transcript, and says nobody for one that ended', async () => {
    const options = { working: false, nowMs: SINCE };
    await expect(wroteSince({ session: SESSION, transcript: null, live: true }, SINCE, options)).rejects.toThrow('no transcript');
    expect(await wroteSince({ session: SESSION, transcript: null, live: false }, SINCE, options)).toBeNull();
  });
});

describe('a Codex transcript', () => {
  it('gives the same answers: a notice by the length of its turn, terminal text at once', async () => {
    const line = (ms: number, type: string, message: string) =>
      ({ type: 'event_msg', timestamp: new Date(ms).toISOString(), payload: { type, message } });
    // Codex narrates while it works, so a text is not the end of the turn.
    const rows = (seconds: number) => [
      line(SINCE + SECOND, 'user_message', MERGE_NOTICE),
      line(SINCE + 10 * SECOND, 'agent_message', 'Checking the branch first.'),
      line(SINCE + SECOND + seconds * SECOND, 'agent_message', 'Done.'),
    ];
    const askCodex = (transcriptRows: object[]) => wroteSince(
      { session: SESSION, live: true, transcript: writeTranscript(join(home, `rollout-${++files}.jsonl`), transcriptRows, SINCE + MINUTE) },
      SINCE, { working: false, nowMs: SINCE + 60 * MINUTE });
    sent(MERGE_NOTICE, 'system', SINCE + SECOND);
    expect(await askCodex(rows(119))).toBeNull();
    expect(await askCodex(rows(120))).toBe('work');
    expect(await askCodex([line(SINCE + SECOND, 'user_message', 'typed in the terminal')])).toBe('person');
  });
});

describe('isFinishNotice', () => {
  it.each<[string, Partial<PullRequestSnapshot>, boolean]>([
    ['merged', { state: 'merged' }, true],
    ['merged, with its last checks', { state: 'merged', checks: 'green' }, true],
    ['closed', { state: 'closed' }, true],
    ['checks failed', { checks: 'red' }, false],
    ['review changed', { reviewState: 'approved' }, false],
  ])('for the watch notice "%s"', (_name, overrides, expected) => {
    expect(isFinishNotice(noticeOf(overrides))).toBe(expected);
  });
});

describe('operatorNeverWrote (PAN-7651)', () => {
  const START = SINCE - 30 * MINUTE;
  const askNever = (rows: readonly object[], read?: Parameters<typeof operatorNeverWrote>[1]) =>
    operatorNeverWrote({ session: SESSION, transcript: writeTranscript(join(home, `${++files}.jsonl`), rows, SINCE) }, read);
  const kickoff = (): object => {
    sent('read the brief and build it', 'agent', START);
    return userRow(START + SECOND, 'read the brief and build it');
  };

  it('is true when only agents, Overdeck and Claude Code wrote', async () => {
    const rows = [kickoff(), endRow(START + MINUTE), taskNotificationRow(START + 2 * MINUTE)];
    sent('go on', 'system', START + 3 * MINUTE);
    rows.push(userRow(START + 3 * MINUTE + SECOND, 'go on'), endRow(START + 4 * MINUTE));
    expect(await askNever(rows)).toBe(true);
  });

  it('is false after one message that the operator sent from the dashboard', async () => {
    const rows = [kickoff()];
    sent('and the docs', 'typed', START + 2 * MINUTE);
    expect(await askNever([...rows, userRow(START + 2 * MINUTE + SECOND, 'and the docs')])).toBe(false);
  });

  it('is false after one message without a stored sender, which can come from the terminal', async () => {
    expect(await askNever([kickoff(), userRow(START + 2 * MINUTE, 'and the docs')])).toBe(false);
    expect(await askNever([kickoff(), userRow(START + 2 * MINUTE, 'From the Flywheel: go')])).toBe(false);
    expect(await askNever([kickoff(), userRow(START + 2 * MINUTE, '[Overdeck] and the docs')])).toBe(false);
    const handoff = '## Conversation Summary Fork\nbuild it';
    expect(await askNever([userRow(START, handoff)])).toBe(true);
    expect(await askNever([kickoff(), userRow(START + 2 * MINUTE, handoff)])).toBe(false);
  });

  it('is false for a typed slash command, a missing transcript and one that was not read from its start', async () => {
    const message = { id: 'm', role: 'user', text: '/compact', createdAt: new Date(START).toISOString() };
    const reading = (messages: object[], historyStartOffset = 0) => vi.fn().mockResolvedValue({ messages, workLog: [], historyStartOffset }) as never;
    expect(await askNever([], reading([{ ...message, localCommand: true }]))).toBe(false);
    expect(await askNever([], reading([], 100))).toBe(false);
    expect(await askNever([], reading([]))).toBe(true);
    expect(await operatorNeverWrote({ session: SESSION, transcript: null })).toBe(false);
  });
});
