/** PAN-7712 WI-3: a merge settles a thread only when it is really finished, and the pass asks again every minute. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PullRequestSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setConversationsAutoSettleOnMerge } from '../control-settings.js';
import { finishedPullRequests } from '../conversation-finished-prs.js';
import { setIssueNeedSource, type IssueNeed } from '../conversation-issue-need.js';
import { linkConversationPullRequest, listConversationPullRequests, setPullRequestLinkSnapshot, unlinkConversationPullRequest } from '../conversation-pull-requests.js';
import { runConversationSettlePass, type SettlePassDeps } from '../conversation-settle-pass.js';
import {
  getConversationTriage, setAutoSettleOverride, settleConversation, snoozeConversation, unsettleConversation, unsnoozeConversation,
} from '../conversation-triage-store.js';
import { onSettleChanged } from '../conversation-wake.js';
import { archiveConversation, createConversation } from '../conversations.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';
import { recordMessageOrigin } from '../message-origins.js';
import { addPullRequestWatch, listPullRequestWatches, removePullRequestWatch, _resetPullRequestWatchStoreForTests } from '../pull-request-watches.js';
import { endRow, toolRow, userRow, writeTranscript } from './transcript-fixtures.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MERGED_AT = Date.parse('2026-12-27T18:46:42.000Z');
const LINKED_AT = MERGED_AT - 60 * MINUTE;
const NOW = MERGED_AT + 5 * MINUTE;

let home: string;
let live: Set<string>;
let working: Set<string>;
let openWork: Set<string>;
let waiting: Set<string>;
let workerParents: Set<string>;
let deps: SettlePassDeps;

const key = (number: number) => ({ host: 'github.com', repository: 'eltmon/overdeck', number, url: `https://github.com/eltmon/overdeck/pull/${number}` });
const iso = (ms: number) => new Date(ms).toISOString();
const snapshot = (overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: 'open', isDraft: false, title: 'title', headBranch: null, baseBranch: 'main', reviewState: 'none', checks: 'green', mergeable: null,
  additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null, mergedAt: null, closedAt: null, syncedAt: iso(MERGED_AT), ...overrides,
});
const transcript = (name: string, rows: readonly object[], modifiedAt = NOW) => writeTranscript(join(home, `${name}.jsonl`), rows, modifiedAt);

/** A live, idle conversation whose last turn ended before the merge. */
function conversation(name: string, options: Partial<Parameters<typeof createConversation>[0]> = {}): string {
  const tmuxSession = name.startsWith('agent-') ? name : `conv-${name}`;
  createConversation({ name, tmuxSession, cwd: home, harness: 'claude-code', ...options });
  live.add(tmuxSession);
  transcript(name, [userRow(MERGED_AT - 30 * MINUTE, 'build it'), endRow(MERGED_AT - 10 * MINUTE)], MERGED_AT - 10 * MINUTE);
  return name;
}
const link = (name: string, number: number, linkedAt = LINKED_AT) => { linkConversationPullRequest(name, key(number), 'manual', linkedAt); };
const open = (number: number) => { setPullRequestLinkSnapshot(key(number), snapshot()); };
const merge = (number: number, at = MERGED_AT) => { setPullRequestLinkSnapshot(key(number), snapshot({ state: 'merged', mergedAt: iso(at) })); };
/** A conversation whose only pull request merged at 18:46:42. */
function merged(name: string, options: Partial<Parameters<typeof createConversation>[0]> = {}): string {
  conversation(name, options);
  link(name, 7693);
  merge(7693);
  return name;
}
const pass = async (at = NOW) => (await runConversationSettlePass({ ...deps, now: () => at })).settled;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7712-merge-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
  _resetPullRequestWatchStoreForTests();
  live = new Set();
  working = new Set();
  openWork = new Set();
  waiting = new Set();
  workerParents = new Set();
  deps = {
    listLiveSessions: async () => live,
    resolveTranscript: async (conv) => join(home, `${conv.name}.jsonl`),
    isWorking: async (conv) => working.has(conv.name),
    hasOpenWork: async (conv) => openWork.has(conv.name),
    listOpenWorkerParents: async () => workerParents,
    listWaitingNames: async () => waiting,
    looks: new Map(),
    log: vi.fn(),
  };
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

// Moved here from pull-request-sync-service.test.ts (PAN-4653).
describe('auto-settle on merge', () => {
  it('is on by default: a merged PR settles a live and idle conversation with reason merge, never archives it, and says so', async () => {
    merged('lead');
    const listener = vi.fn();
    const stop = onSettleChanged(listener);
    expect(await pass()).toEqual(['lead']);
    stop();
    expect(getConversationTriage('lead')).toMatchObject({ settledAt: iso(NOW), settleReason: 'merge' });
    expect(listener).toHaveBeenCalledWith(['lead']);
  });

  it('settles when the PR is closed without merging, and when the session has ended', async () => {
    conversation('lead');
    link('lead', 24);
    setPullRequestLinkSnapshot(key(24), snapshot({ state: 'closed', closedAt: iso(MERGED_AT) }));
    live.clear();
    expect(await pass()).toEqual(['lead']);
    expect(getConversationTriage('lead')?.settleReason).toBe('merge');
  });

  it('follows the override of the conversation, else the global setting', async () => {
    for (const name of ['inherits', 'on', 'off']) merged(name);
    setAutoSettleOverride('on', 'on');
    setAutoSettleOverride('off', 'off');
    setConversationsAutoSettleOnMerge(false);
    expect(await pass()).toEqual(['on']);
    setConversationsAutoSettleOnMerge(true);
    expect(await pass()).toEqual(['inherits']);
  });

  it('never settles an agent conversation, the Flywheel, or a conversation that is being forked or was released', async () => {
    for (const name of ['agent-pan-77', 'conv-flywheel', 'forking', 'released']) {
      merged(name, name === 'forking' ? { forkStatus: 'summarizing' } : {});
      setAutoSettleOverride(name, 'on');
    }
    getOverdeckDatabase().prepare("UPDATE conversations SET released_to = 'laptop' WHERE name = 'released'").run();
    expect(await pass()).toEqual([]);
  });

  it('waits while another linked PR is open or was never read, not for one that was unlinked', async () => {
    merged('lead');
    link('lead', 21);
    expect(await pass()).toEqual([]);
    open(21);
    expect(await pass()).toEqual([]);
    unlinkConversationPullRequest('lead', key(21));
    expect(await pass()).toEqual(['lead']);
  });

  it('does not settle on a PR that was linked after it was merged', async () => {
    conversation('late');
    link('late', 22, MERGED_AT + 2 * SECOND);
    merge(22);
    expect(await pass()).toEqual([]);
  });

  it('settles every conversation that was linked before the merge, also when nobody saw the PR open', async () => {
    for (const name of ['watched', 'fresh']) {
      conversation(name);
      link(name, 23);
    }
    merge(23);
    expect((await pass()).sort()).toEqual(['fresh', 'watched']);
  });

  it('keeps an earlier manual settle and its reason', async () => {
    merged('lead');
    settleConversation('lead', 'manual', MERGED_AT - SECOND);
    expect(await pass()).toEqual([]);
    expect(getConversationTriage('lead')?.settleReason).toBe('manual');
  });

  it('does not settle a conversation snoozed into the future, nor one whose snooze the user ended after the merge', async () => {
    merged('lead');
    snoozeConversation('lead', NOW + MINUTE);
    expect(await pass()).toEqual([]);
    expect(getConversationTriage('lead')?.snoozedUntil).toBe(iso(NOW + MINUTE));
    unsnoozeConversation('lead', NOW);
    expect(await pass(NOW + 2 * MINUTE)).toEqual([]);
  });

  it('leaves a conversation open whose snooze ended by itself after the merge, until the next PR is merged', async () => {
    // Snoozed before the merge, and snoozed from the row that the merge had settled.
    for (const name of ['before', 'from-settled']) merged(name);
    snoozeConversation('before', NOW + MINUTE);
    expect(await pass()).toEqual(['from-settled']);
    snoozeConversation('from-settled', NOW + MINUTE);

    const readTranscript = vi.fn();
    expect((await runConversationSettlePass({ ...deps, readTranscript, now: () => NOW + 2 * MINUTE })).settled).toEqual([]);
    expect(readTranscript).not.toHaveBeenCalled();

    for (const name of ['before', 'from-settled']) link(name, 7700, NOW + 2 * MINUTE);
    merge(7700, NOW + 3 * MINUTE);
    expect((await pass(NOW + 4 * MINUTE)).sort()).toEqual(['before', 'from-settled']);
  });

  it('settles a conversation whose snooze had ended before the merge', async () => {
    merged('lead');
    snoozeConversation('lead', MERGED_AT - SECOND);
    expect(await pass()).toEqual(['lead']);
  });

  it('leaves a conversation that was opened by hand open, until the next PR is merged', async () => {
    merged('lead');
    expect(await pass()).toEqual(['lead']);
    unsettleConversation('lead', NOW + SECOND);
    expect(await pass(NOW + MINUTE)).toEqual([]);

    link('lead', 7700, NOW + MINUTE);
    merge(7700, NOW + 2 * MINUTE);
    expect(await pass(NOW + 3 * MINUTE)).toEqual(['lead']);
  });
});

describe('what holds the settle', () => {
  it.each<[string, () => void, () => void]>([
    ['a turn that runs', () => { working.add('lead'); }, () => working.clear()],
    ['a compaction or a background task', () => { openWork.add('lead'); }, () => openWork.clear()],
    ['a question, a permission prompt or a plan approval', () => { waiting.add('lead'); }, () => waiting.clear()],
    ['a live worker without a report', () => { workerParents.add('conv-lead'); }, () => workerParents.clear()],
  ])('%s, and a later pass settles, also after a restart', async (_name, begin, end) => {
    merged('lead');
    begin();
    expect(await pass()).toEqual([]);
    end();
    deps.looks = new Map();
    expect(await pass(NOW + 10 * MINUTE)).toEqual(['lead']);
  });

  it('not a worker of somebody else', async () => {
    merged('lead');
    workerParents.add('conv-other');
    expect(await pass()).toEqual(['lead']);
  });

  it('a watch of a pull request, until it is gone', async () => {
    merged('lead');
    const owner = { agentId: 'lead', agentKind: 'conversation' as const };
    await addPullRequestWatch({ ...owner, key: key(7693), last: { state: 'open', checks: 'green', reviewState: 'none', mergeable: null } });
    expect(await pass()).toEqual([]);
    const [watch] = await listPullRequestWatches(owner);
    await removePullRequestWatch(watch!.id, owner);
    expect(await pass()).toEqual(['lead']);
  });

  it('a lane that works', async () => {
    merged('lead');
    conversation('lane', { parentName: 'lead', lane: { run: 'r1', key: 'a', role: 'builder' } });
    working.add('lane');
    expect(await pass()).toEqual([]);
    working.clear();
    expect(await pass()).toEqual(['lead']);
  });

  it('a message in the second of the merge or later, not one before it', async () => {
    for (const name of ['before', 'same', 'after']) merged(name);
    const typed = (name: string, now: number) => recordMessageOrigin({ session: `conv-${name}`, text: 'one more thing', origin: 'typed', sender: null, now });
    typed('before', MERGED_AT - 1);
    typed('same', MERGED_AT);
    typed('after', MERGED_AT + MINUTE);
    // GitHub gives whole seconds, so a merge at .700 reads like one at .000.
    merge(7693, MERGED_AT + 700);
    expect(await pass()).toEqual(['before']);
  });

  it('text in the terminal after the merge', async () => {
    merged('lead');
    transcript('lead', [userRow(MERGED_AT + SECOND, 'also fix the docs'), endRow(MERGED_AT + 5 * SECOND)]);
    expect(await pass()).toEqual([]);
  });

  it("an agent's message that started 2 minutes of work, but not the notice of the finished pull request", async () => {
    const say = (name: string, text: string) => {
      merged(name);
      recordMessageOrigin({ session: `conv-${name}`, text, origin: 'system', sender: null, now: MERGED_AT + SECOND });
      transcript(name, [userRow(MERGED_AT + SECOND, text), toolRow(MERGED_AT + 9 * SECOND), endRow(MERGED_AT + 5 * MINUTE)]);
    };
    say('told', 'CI is red on main');
    say('noticed', '[Overdeck] eltmon/overdeck#7693: merged; checks passed (was pending). https://github.com/eltmon/overdeck/pull/7693 The watch has ended.');
    expect(await pass(NOW + 10 * MINUTE)).toEqual(['noticed']);
  });

  it('anything that cannot be read: liveness, the watches, a transcript, the pending questions', async () => {
    merged('lead');
    const broken: Partial<SettlePassDeps>[] = [
      { listLiveSessions: async () => null },
      { listWaitingNames: async () => null },
      { isWorking: async () => { throw new Error('unknown'); } },
      { resolveTranscript: async () => null },
      { listOpenWorkerParents: async () => { throw new Error('unknown'); } },
    ];
    for (const change of broken) expect((await runConversationSettlePass({ ...deps, now: () => NOW, ...change })).settled).toEqual([]);
    writeFileSync(join(home, 'pr-watches.json'), 'not json');
    expect(await pass()).toEqual([]);
  });

  it('a message that arrives while the pass looks', async () => {
    merged('lead');
    const listWaitingNames = async () => {
      recordMessageOrigin({ session: 'conv-lead', text: 'wait', origin: 'typed', sender: null, now: NOW });
      return waiting;
    };
    expect((await runConversationSettlePass({ ...deps, now: () => NOW, listWaitingNames })).settled).toEqual([]);
  });

  it('a snooze, an opening by hand or an archive that arrives while the pass looks', async () => {
    const changes: Record<string, () => void> = {
      snoozed: () => snoozeConversation('snoozed', NOW + MINUTE),
      'snooze-over': () => snoozeConversation('snooze-over', NOW - SECOND),
      opened: () => unsettleConversation('opened', NOW),
      archived: () => archiveConversation('archived'),
    };
    for (const name of Object.keys(changes)) merged(name);
    const listWaitingNames = async () => { for (const change of Object.values(changes)) change(); return waiting; };
    expect((await runConversationSettlePass({ ...deps, now: () => NOW, listWaitingNames })).settled).toEqual([]);
  });
});

describe('an issue that needs somebody', () => {
  const need: IssueNeed = { issueId: 'PAN-7693', text: 'PAN-7693 does not close by itself.', details: 'why' };
  let held: Set<string>;
  /** The pull request of `name` merged from the branch of PAN-7693. */
  function mergedFor(name: string): void {
    conversation(name);
    link(name, 7693);
    setPullRequestLinkSnapshot(key(7693), snapshot({ state: 'merged', mergedAt: iso(MERGED_AT), headBranch: 'feature/pan-7693' }));
  }
  beforeEach(() => {
    held = new Set();
    setIssueNeedSource((issueId) => (held.has(issueId) ? need : null));
  });
  afterEach(() => setIssueNeedSource(null));

  it('wakes a thread that its merge settled, once: not again in the next pass, after a settle by hand, or after a restart', async () => {
    mergedFor('lead');
    expect(await pass()).toEqual(['lead']);
    held.add('PAN-7693');
    // It needs no terminal backend to answer.
    const woken = await runConversationSettlePass({ ...deps, now: () => NOW + MINUTE, listLiveSessions: async () => null });
    expect(woken).toEqual({ woken: ['lead'], settled: [] });

    deps.looks = new Map();
    expect(await runConversationSettlePass({ ...deps, now: () => NOW + 2 * MINUTE })).toEqual({ woken: [], settled: [] });
    settleConversation('lead', 'manual', NOW + 3 * MINUTE);
    expect(await runConversationSettlePass({ ...deps, now: () => NOW + 4 * MINUTE })).toEqual({ woken: [], settled: [] });
    expect(getConversationTriage('lead')?.settleReason).toBe('manual');
  });

  it('keeps a finished thread open, until the problem is gone', async () => {
    mergedFor('lead');
    held.add('PAN-7693');
    expect(await pass()).toEqual([]);
    held.clear();
    expect(await pass()).toEqual(['lead']);
  });

  it('wakes also when another pull request was linked after the settle', async () => {
    mergedFor('lead');
    await pass();
    link('lead', 7700, NOW + SECOND);
    open(7700);
    held.add('PAN-7693');
    expect((await runConversationSettlePass({ ...deps, now: () => NOW + MINUTE })).woken).toEqual(['lead']);
  });

  it('leaves idle settles and threads of other issues alone', async () => {
    mergedFor('idle');
    settleConversation('idle', 'idle', NOW);
    conversation('other');
    settleConversation('other', 'merge', NOW);
    held.add('PAN-7693');
    expect((await runConversationSettlePass({ ...deps, now: () => NOW + MINUTE })).woken).toEqual([]);
  });
});

describe('a thread', () => {
  it("settles its root by the merge of a successor's pull request, not by that of a lane or of a lane's successor", async () => {
    conversation('lead');
    conversation('successor', { parentName: 'lead' });
    conversation('other');
    conversation('lane', { parentName: 'other', lane: { run: 'r1', key: 'a', role: 'builder' } });
    conversation('lane-successor', { parentName: 'lane' });
    for (const name of ['successor', 'lane', 'lane-successor']) link(name, 7693);
    merge(7693);
    expect(await pass()).toEqual(['lead']);
    expect(getConversationTriage('successor')?.settledAt).toBeNull();
  });

  it('waits for the open pull request of the root when the one of a successor merged', async () => {
    conversation('lead');
    conversation('successor', { parentName: 'lead' });
    link('lead', 7600);
    open(7600);
    link('successor', 7693);
    merge(7693);
    expect(await pass()).toEqual([]);
  });
});

describe('the cost of a pass', () => {
  it('asks no liveness when no thread is in question', async () => {
    conversation('lead');
    const listLiveSessions = vi.fn(async () => live);
    await runConversationSettlePass({ ...deps, listLiveSessions });
    expect(listLiveSessions).not.toHaveBeenCalled();
  });

  it('reads the pending questions and the workers at most once, and only for a thread that got that far', async () => {
    for (const name of ['a', 'b', 'typed']) merged(name);
    recordMessageOrigin({ session: 'conv-typed', text: 'more', origin: 'typed', sender: null, now: NOW });
    const listWaitingNames = vi.fn(async () => waiting);
    const listOpenWorkerParents = vi.fn(async () => workerParents);
    await runConversationSettlePass({ ...deps, now: () => NOW, listWaitingNames, listOpenWorkerParents });
    await runConversationSettlePass({ ...deps, now: () => NOW, listWaitingNames, listOpenWorkerParents });
    expect(listWaitingNames).toHaveBeenCalledTimes(1);
    expect(listOpenWorkerParents).toHaveBeenCalledTimes(1);
  });
});

describe('finishedPullRequests', () => {
  it('gives the counted ones newest first, dated by merge, else close, else update', () => {
    conversation('lead');
    for (const number of [1, 2, 3]) link('lead', number);
    setPullRequestLinkSnapshot(key(1), snapshot({ state: 'closed', updatedAt: iso(MERGED_AT + 900) }));
    setPullRequestLinkSnapshot(key(2), snapshot({ state: 'merged', mergedAt: iso(MERGED_AT + MINUTE), closedAt: iso(MERGED_AT + 2 * MINUTE) }));
    setPullRequestLinkSnapshot(key(3), snapshot({ state: 'closed', closedAt: iso(MERGED_AT - MINUTE), updatedAt: iso(NOW) }));
    expect(finishedPullRequests(listConversationPullRequests('lead'))?.map((pr) => [pr.link.number, pr.finishedAtMs])).toEqual([
      [2, MERGED_AT + MINUTE], [1, MERGED_AT], [3, MERGED_AT - MINUTE],
    ]);
  });

  it('gives null when a finished one has no date at all', () => {
    conversation('lead');
    link('lead', 1);
    setPullRequestLinkSnapshot(key(1), snapshot({ state: 'merged' }));
    expect(finishedPullRequests(listConversationPullRequests('lead'))).toBeNull();
  });
});
