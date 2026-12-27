/**
 * PAN-7637: a start as it is for a person: tickets that were closed in the last days still have their branches, one
 * ticket changed while Overdeck was down, what is kept is from yesterday, and the open tabs connect again before the
 * first answer of GitHub is there.
 *
 * The world and the services are those of `github-start-budget.test.ts`. The first life learns everything, with the tabs
 * open. The second one is measured. It is the scene of the start of 2026-12-27 12:42:48, which had 32 looks.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeTrainBoard } from '../../src/dashboard/server/services/merge-train-board-types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sendMessages, TESTED_PR, type SentMessage } from './github-start-events.js';
import { closeWorld, FIRST, MINUTE, OPEN_PRS, openWorld, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const CLOSED_TICKETS = 210;
const STATISTICS = /\$label:String!,\$after:String,\$since:DateTime/;

let world: StartWorld;
let start: MeasuredLife;
let startedAt: number;
/** What the rows of the project tree got for their pull requests, and how old the tickets of the statistics were, by read. */
let addresses: Array<string | null>;
let ticketsAt: string[];
let boards: MergeTrainBoard[];
/** What the conversation was told. */
let told: string[];
let messages: SentMessage[];

/** The conversation `linked` waits to hear of the tests of one pull request. */
async function watchPullRequest(): Promise<() => void> {
  const { addPullRequestWatch } = await import('../../src/lib/overdeck/pull-request-watches.js');
  const { notifyPullRequestWatches } = await import('../../src/dashboard/server/services/pull-request-watch-notifier.js');
  const { startPullRequestWatchLooks } = await import('../../src/dashboard/server/services/pull-request-watch-looks.js');
  await addPullRequestWatch({
    agentId: 'linked', agentKind: 'conversation', key: { host: 'github.com', repository: FIRST, number: TESTED_PR, url: `https://github.com/${FIRST}/pull/${TESTED_PR}` },
    last: { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true },
  });
  return startPullRequestWatchLooks({ notify: (snapshots) => notifyPullRequestWatches(snapshots, {
    listActiveOwners: async () => new Set(['conversation:linked']), deliverToAgent: async () => false,
    deliverToConversation: async (_name, text) => { told.push(text); return true; },
  }) });
}

/** The project page with five open rows, the Flywheel page, the merge train board, and a conversation that watches a pull request. */
async function openTabs(): Promise<() => void> {
  addresses = [];
  ticketsAt = [];
  boards = [];
  told = [];
  const { readIssueMrUrl } = await import('../../src/dashboard/server/services/issue-mr-url.js');
  const { computeSubstrateStats } = await import('../../src/lib/flywheel/substrate-stats.js');
  const { getMergeTrainBoard } = await import('../../src/dashboard/server/services/merge-train-board.js');
  const project = join(world.repositories, 'r1');
  const rows = async () => { addresses.push(...await Promise.all(OPEN_PRS.map((number) => readIssueMrUrl(`STA-${number}`, join(project, 'workspaces', `feature-sta-${number}`))))); };
  const flywheel = async () => { ticketsAt.push((await computeSubstrateStats({ projectPath: project })).issuesAt ?? 'unknown'); };
  void rows();
  void flywheel();
  const board = async () => { boards.push(await getMergeTrainBoard()); };
  void board();
  const timers = [setInterval(() => { void flywheel(); }, MINUTE), setInterval(() => { void rows(); }, 2 * MINUTE), setInterval(() => { void board(); }, 15_000)];
  const stopWatching = await watchPullRequest();
  return () => {
    for (const timer of timers) clearInterval(timer);
    stopWatching();
  };
}

beforeAll(async () => {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-start-tabs-')));
  world.addClosedTickets(CLOSED_TICKETS);
  world.relayRuns = true;
  await runLife(world, openTabs);
  world.changeOneTicket();
  world.ageKeptAnswers(1.5);
  startedAt = Date.now();
  start = await runLife(world, async () => {
    const closeTabs = await openTabs();
    const { sent, stop } = sendMessages(world);
    messages = sent;
    return () => { closeTabs(); stop(); };
  });
}, 120_000);

afterAll(() => closeWorld(world));

const sent = (pattern: RegExp): string[] => start.received.map(({ what }) => what).filter((what) => pattern.test(what));

describe('a start with open tabs', () => {
  it('asks about no ticket that is known to be closed', () => {
    expect(sent(/issue\(number: 2\d{3}\)/)).toEqual([]);
  });

  it('gives each row the address of its pull request, and asks GitHub for none', () => {
    expect(addresses.slice(0, OPEN_PRS.length)).toEqual(OPEN_PRS.map((number) => `https://github.com/acme/r1/pull/${number}`));
    expect(start.received.filter(({ call, what }) => call?.caller === 'ui' && !STATISTICS.test(what)).map(({ what }) => what)).toEqual([]);
  });

  it('asks at most one question for the statistics, and shows them', () => {
    expect(sent(STATISTICS).length).toBeLessThanOrEqual(1);
    expect(ticketsAt.length).toBeGreaterThan(3);
    expect(ticketsAt).not.toContain('unknown');
    // The kept ones with their age at once, then those that the question brought up to date.
    expect(Date.parse(ticketsAt.at(-1)!) - Date.parse(ticketsAt[0]!)).toBeGreaterThan(24 * 60 * MINUTE);
  });

  it('has at most 20 looks, and the budget would refuse none', () => {
    const looks = start.received.filter(({ call }) => call?.class === 'background' || call?.class === 'pulse').map(({ call, what }) => `${call!.caller}: ${what}`);
    expect(start.report.automatic, looks.join('\n')).toBeLessThanOrEqual(20);
    expect(start.report.refused).toBe(0);
  });

  it('asks only the made-up GitHub, and nothing that it cannot answer', () => {
    expect(world.strays).toEqual([]);
    expect(world.unknown).toEqual([]);
  });
});
