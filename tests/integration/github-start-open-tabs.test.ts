/**
 * PAN-7637, PAN-7464: a start as it is for a person: tickets that were closed in the last days still have their
 * branches, one ticket changed while Overdeck was down, what is kept is from yesterday, and the open tabs connect again
 * before the first answer of GitHub is there. Then GitHub sends its messages (`github-start-events.ts`), with a merge
 * in minute 1.
 *
 * The world and the services are those of `github-start-budget.test.ts`. The first life learns everything, with the tabs
 * open. The next ones are measured: without messages, after a day without the server, with messages, and with messages
 * while the limit acts with only 13 places. It is the scene of the start of 2026-12-27 12:42:48, which had 32 looks. Each look
 * has the name that the ledger gives it, and `github-start-causes.ts` holds the world to the real starts.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MergeTrainBoard } from '../../src/dashboard/server/services/merge-train-board-types.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { APPROVED_PR, LABELLED_TICKET, MERGED_PR, NEW_HEAD, PUSHED_PR, sendMessages, TESTED_PR, type SentMessage } from './github-start-events.js';
import { namesAsker } from '../../src/lib/call-site.js';
import { START_CAUSES } from './github-start-causes.js';
import { closeWorld, FIRST, MINUTE, OLD_TICKETS, OPEN_PRS, openWorld, runLife, type MeasuredLife, type StartWorld } from './github-start-world.js';

const CLOSED_TICKETS = 210;
const STATISTICS = /\$label:String!,\$after:String,\$since:DateTime/;
const THREADS = /nodes\{number reviewThread/;

let world: StartWorld;
let start: MeasuredLife;
/** The same start while GitHub has nothing to tell. */
/** It learns everything. */
let first: MeasuredLife;
let withoutMessages: MeasuredLife;
let startedAt: number;
/** The computer was off for a day, so everything that counts by time is due. */
let allDue: MeasuredLife;
let allDueAt: number;
/** The same with the messages and the merge in minute 1. */
let allDueWithMerge: MeasuredLife;
let allDueEnd: { after: unknown; messages: SentMessage[]; boards: MergeTrainBoard[]; told: string[] };
let mergeAt: number;
/** What the rows of the project tree got for their pull requests, and how old the tickets of the statistics were, by read. */
/** An open ticket without a pull request, and nothing about it changes. */
const WITHOUT_PR = 950;
/** An old ticket with an open page. Its branch merges while Overdeck is down, before the last start (PAN-7749). */
const MERGES_LATER = 951;
/** The pull request that its page showed at the end of each life; null for none. */
let mergedOf: number | null | undefined;
const mergedInLives: Array<typeof mergedOf> = [];
let addresses: Array<string | null>;
let ticketsAt: string[];
let boards: MergeTrainBoard[];
/** What the conversation was told. */
let told: string[];
let messages: SentMessage[];
let failedDispatches: string[];
/** What the server knows at the end of the start. */
let after: unknown;
/** The same start while the limit acts with 13 places in place of 20, for 7 minutes, and what came of it (PAN-7668). */
let scarce: MeasuredLife;
let scarceAt: number;
let scarceEnd: { after: unknown; messages: SentMessage[]; boards: MergeTrainBoard[]; told: string[] };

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
  mergedOf = undefined;
  const { readIssueMrUrl } = await import('../../src/dashboard/server/services/issue-mr-url.js');
  const { computeSubstrateStats } = await import('../../src/lib/flywheel/substrate-stats.js');
  const { getMergeTrainBoard } = await import('../../src/dashboard/server/services/merge-train-board.js');
  const { readMergedPullRequestForBranch } = await import('../../src/lib/overdeck/pr-listing.js');
  const { getSharedIssueService } = await import('../../src/dashboard/server/services/issue-service-singleton.js');
  const { githubStateSource } = await import('../../src/dashboard/server/services/github-wait/sources.js');
  const project = join(world.repositories, 'r1');
  const rows = async () => { addresses.push(...await Promise.all(OPEN_PRS.map((number) => readIssueMrUrl(`STA-${number}`, join(project, 'workspaces', `feature-sta-${number}`))))); };
  const flywheel = async () => { ticketsAt.push((await computeSubstrateStats({ projectPath: project })).issuesAt ?? 'unknown'); };
  void rows();
  // The open page of a ticket without a pull request asks for one every few seconds (PAN-7747).
  const withoutPr = () => { void readIssueMrUrl(`STA-${WITHOUT_PR}`, project); };
  withoutPr();
  void flywheel();
  const board = async () => { boards.push(await getMergeTrainBoard()); };
  void board();
  // The project tree shows who acts on each repository.
  void (await import('../../src/lib/github-repo-identity.js')).collectGitHubIdentities();
  // The page of an order book asks for the tickets that the list does not hold.
  void getSharedIssueService().backfillIssues([...OLD_TICKETS, MERGES_LATER].map((number) => `STA-${number}`));
  const timers = [setInterval(withoutPr, 5_000), setInterval(() => { void flywheel(); }, MINUTE), setInterval(() => { void rows(); }, 2 * MINUTE), setInterval(() => { void board(); }, 15_000)];
  // What the state of a ticket asks that was closed before the lists begin, as one with an open page.
  timers.push(setTimeout(() => { void readMergedPullRequestForBranch(project, `feature/sta-${OLD_TICKETS[0]}`); }, 15_000));
  timers.push(setInterval(() => {
    void readMergedPullRequestForBranch(project, `feature/sta-${MERGES_LATER}`).then((row) => { mergedOf = row?.number ?? null; });
  }, 15_000));
  // The health strip of the Flywheel page shows the CI of main.
  timers.push(setTimeout(() => { void githubStateSource().readCi(FIRST, 'main'); }, 5_000));
  const stopWatching = await watchPullRequest();
  return () => {
    for (const timer of timers) clearInterval(timer);
    stopWatching();
  };
}

beforeAll(async () => {
  world = await openWorld(mkdtempSync(join(tmpdir(), 'github-start-tabs-')));
  world.addClosedTickets(CLOSED_TICKETS);
  world.issues.get(FIRST)!.push({ number: WITHOUT_PR, state: 'open', labels: [], updatedAt: new Date(Date.now() - 24 * 60 * MINUTE).toISOString() }); // wall-clock-ok: the faked clock
  world.issues.get(FIRST)!.push({ number: MERGES_LATER, state: 'closed', labels: [], updatedAt: new Date(Date.now() - 90 * 24 * 60 * MINUTE).toISOString() }); // wall-clock-ok: the faked clock
  world.relayRuns = true;
  // It learns everything, as a home does in its first hours (`github-start-new-user.test.ts`).
  first = await runLife(world, openTabs, { places: 1_000 });
  mergedInLives.push(mergedOf);
  world.changeWhileDown();
  world.ageKeptAnswers(1.5);
  withoutMessages = await runLife(world, openTabs);
  mergedInLives.push(mergedOf);
  vi.setSystemTime(Date.now() + 25 * 60 * MINUTE);
  world.changeWhileDown();
  allDueAt = Date.now();
  allDue = await runLife(world, openTabs);
  mergedInLives.push(mergedOf);
  world.changeWhileDown();
  world.github.repositories.get(FIRST)!.prs.push({ number: 5_000, state: 'merged', branch: `feature/sta-${MERGES_LATER}`, updatedAt: new Date().toISOString() });
  world.ageKeptAnswers(1.5);
  const withMessages = (limits?: { minutes: number; places?: number }) => runLife(world, async () => {
    const { gitHubLocalState } = await import('../../src/lib/github-state/local-state.js');
    const { getSharedIssueService } = await import('../../src/dashboard/server/services/issue-service-singleton.js');
    const closeTabs = await openTabs();
    const { sent, stop } = sendMessages(world);
    messages = sent;
    return () => {
      closeTabs();
      stop();
      const pullRequest = (number: number) => gitHubLocalState()!.pullRequest(FIRST, number)?.value;
      const ticket = (number: number) => {
        const row = getSharedIssueService().getCachedTrackerIssues().find(({ identifier }: { identifier: string }) => identifier === `STA-${number}`);
        return { state: String(row?.state), labels: row?.labels as string[] };
      };
      const main = gitHubLocalState()!.defaultBranch(FIRST)?.value;
      after = { main: [main?.sha, main?.checks], merged: pullRequest(MERGED_PR)?.state, pushed: pullRequest(PUSHED_PR)?.headSha, approved: pullRequest(APPROVED_PR)?.reviewDecision, labels: ticket(LABELLED_TICKET).labels, ticketOfMerge: ticket(MERGED_PR) };
    };
  }, limits);
  const putBack = world.snapshot();
  vi.setSystemTime(Date.now() + 25 * 60 * MINUTE);
  mergeAt = Date.now();
  // Longer than the 5 minutes: what is refused in them comes after them.
  allDueWithMerge = await withMessages({ minutes: 7 });
  allDueEnd = { after, messages, boards, told };
  putBack();
  scarceAt = Date.now();
  scarce = await withMessages({ minutes: 7, places: 13 });
  scarceEnd = { after, messages, boards, told };
  putBack();
  startedAt = Date.now();
  start = await withMessages();
  mergedInLives.push(mergedOf);
  failedDispatches = vi.mocked(console.error).mock.calls.map((args) => args.map(String).join(' ')).filter((text) => text.includes('[webhook]'));
}, 240_000);

afterAll(() => closeWorld(world));

type Look = MeasuredLife['received'][number];
const looks = (life = start): Look[] => life.received.filter(({ call }) => call?.class === 'background' || call?.class === 'pulse');
const isCause = ({ caller, by }: { caller: string; by: string }, look: Look): boolean => look.call!.caller === caller && look.by.split('<').includes(by);

/** One line for each cause: how often, who, and in which seconds of the start. */
function namedLooks(life = start, from = startedAt): string {
  const causes = Map.groupBy(looks(life), (look) => {
    const cause = START_CAUSES.find((candidate) => isCause(candidate, look));
    return `${look.call!.caller} ${cause?.by ?? `(not in the list) ${look.by}`}`;
  });
  return [...causes].map(([name, all]) => `${all.length} x ${name}, at second ${all.map(({ at }) => Math.round((at - from) / 1_000)).join(', ')}`).join('\n');
}

const sent = (pattern: RegExp): string[] => start.received.map(({ what }) => what).filter((what) => pattern.test(what));

function expectEverythingTakenOver(seen: { after: unknown; messages: SentMessage[] }): void {
  expect(seen.messages.map(({ event }) => event).filter((event, i, all) => all.indexOf(event) === i)).toEqual(['issues', 'pull_request', 'push', 'check_run', 'check_suite', 'workflow_run', 'pull_request_review']);
  expect(seen.messages.filter(({ status }) => status !== 200)).toEqual([]);
  expect(seen.after).toEqual({
    main: ['main-merged', 'success'], merged: 'merged', pushed: NEW_HEAD, approved: 'APPROVED', labels: ['planned', 'performance'],
    // The merge closed the ticket, and the step after it opened it again and set both labels.
    ticketOfMerge: { state: 'verifying_on_main', labels: ['merged', 'verifying-on-main'] },
  });
}

function expectTrainAndMessage(seen: { boards: MergeTrainBoard[]; told: string[] }): void {
  const own = seen.boards.at(-1)!.projects.find(({ projectKey }) => projectKey === 'r1');
  expect(own).toMatchObject({ repo: FIRST });
  expect(own).not.toHaveProperty('error');
  expect(own?.cars.map(({ issueId }) => issueId)).toEqual([TESTED_PR, APPROVED_PR].map((number) => `STA-${number}`));
  expect(own?.recent.flatMap(({ issueIds }) => issueIds)).toContain(`STA-${MERGED_PR}`);
  expect(seen.told).toEqual([expect.stringContaining(`${FIRST}#${TESTED_PR}: checks passed`)]);
}

describe('a start with open tabs', () => {
  it('asks about no ticket that is known to be closed', () => {
    expect(sent(/issue\(number: 2\d{3}\)/)).toEqual([]);
  });

  it('gives each row the address of its pull request, and asks GitHub for none', () => {
    expect(addresses.slice(0, OPEN_PRS.length)).toEqual(OPEN_PRS.map((number) => `https://github.com/acme/r1/pull/${number}`));
    expect(start.received.filter(({ call, what }) => call?.caller === 'ui' && !STATISTICS.test(what) && !THREADS.test(what)).map(({ what }) => what)).toEqual([]);
  });

  it('asks for the pull request of a ticket without one in the first start only, though its page is open in each (PAN-7747)', () => {
    const asked = (life: MeasuredLife) => life.received.filter(({ what }) => what.includes(`feature/sta-${WITHOUT_PR}`)).length;
    expect(asked(first)).toBe(1);
    expect([withoutMessages, allDue, start].map(asked)).toEqual([0, 0, 0]);
  });

  it('asks in the first start only whether an old branch merged, and shows a merge from while it was down (PAN-7749)', () => {
    const asked = (life: MeasuredLife) => looks(life).filter(({ by }) => by.split('<').includes('findMergedPullRequest')).map(({ at }) => Math.round((at - life.received[0]!.at) / MINUTE));
    // Once for each, however often its page asks. The branches of the other old tickets did merge.
    expect(asked(first)).toHaveLength(OLD_TICKETS.length + 1);
    // The third start is a day later, and the 24 hours end after its 5 minutes.
    expect([withoutMessages, allDue, start].map((life) => asked(life).filter((minute) => minute < 5))).toEqual([[], [], []]);
    // The merge comes from the list of the first pulse.
    expect(mergedInLives).toEqual([null, null, null, 5_000]);
  });

  it('every look of every start says who asked (PAN-7747)', () => {
    const unnamed = [first, withoutMessages, allDue, allDueWithMerge, start].flatMap((life) => looks(life).filter(({ by }) => !namesAsker(by)));
    expect(unnamed.length, `these names say nothing: the callers are lost at a timer or a shared question (withCallersOf)\n${unnamed.map(({ call, by }) => `${call!.caller}: ${by}`).join('\n')}`).toBe(0);
  });

  it('asks at most one question for the statistics, and shows them', () => {
    expect(sent(STATISTICS).length).toBeLessThanOrEqual(1);
    expect(ticketsAt.length).toBeGreaterThan(3);
    expect(ticketsAt).not.toContain('unknown');
    // The kept ones with their age at once, then those that the question brought up to date.
    expect(Date.parse(ticketsAt.at(-1)!) - Date.parse(ticketsAt[0]!)).toBeGreaterThan(24 * 60 * MINUTE);
  });

  it('has at most 20 looks while GitHub has nothing to tell, and the limit refuses none', () => {
    expect(withoutMessages.report.automatic).toBeLessThanOrEqual(20);
    expect(withoutMessages.report.refused).toBe(0);
  });

  it('opens at most 6 connections in its 5 minutes, also after a day off and with a merge (PAN-7755)', () => {
    const opened = [withoutMessages, start, allDue, allDueWithMerge].map(({ report }) => report.connections);
    expect(Math.max(...opened), opened.join()).toBeLessThanOrEqual(6);
  });

  it('has at most 20 looks with a merge in minute 1, each with a name', () => {
    expect(start.report.automatic, namedLooks()).toBeLessThanOrEqual(20);
    // One place is kept for the pulse for each minute to come, so a look may wait, but none is missing for long (PAN-7648).
    expect(start.report.looks!.longestGapMs, `${JSON.stringify(start.report.looks)}\n${namedLooks()}`).toBeLessThanOrEqual(60_000);
    expect(looks()).toHaveLength(start.report.automatic);
    expect(looks().filter(({ by }) => by === '')).toEqual([]);
  });

  it('shows each cause of a real start, or says why not', () => {
    const seen = START_CAUSES.map((cause) => ({ ...cause, count: looks().filter((look) => isCause(cause, look)).length }));
    expect(seen.filter(({ notShown, count, starts }) => notShown === undefined && count < Math.max(1, starts[0])).map(({ caller, by }) => `${caller} ${by} is missing`), namedLooks()).toEqual([]);
    // A reason that is no longer true.
    expect(seen.filter(({ notShown, count }) => notShown !== undefined && count > 0).map(({ caller, by }) => `${caller} ${by} is shown`)).toEqual([]);
    expect(looks().filter((look) => !START_CAUSES.some((cause) => isCause(cause, look))).map(({ call, by }) => `${call!.caller}: ${by}`)).toEqual([]);
  });

  it('takes over every message of GitHub, with a merge in minute 1', () => {
    expectEverythingTakenOver({ after, messages });
    expect(failedDispatches).toEqual([]);
  });

  it('shows the merge train, and tells once that the watched tests passed', () => {
    expectTrainAndMessage({ boards, told });
  });

  describe('while the limit acts and only 13 places are there (PAN-7668)', () => {
    it('has every message taken over, the merge train right and everybody told after 7 minutes', () => {
      expect(scarce.report).toMatchObject({ enforced: true, limit: 13 });
      expect(scarce.report.automatic).toBeLessThanOrEqual(13);
      // Not a scarce start by name only.
      expect(scarce.report.refused).toBeGreaterThan(2);
      expectEverythingTakenOver(scarceEnd);
      expectTrainAndMessage(scarceEnd);
    });

    it('nobody is refused twice: each comes back at its own time, and finds a place', () => {
      const named = namedLooks(scarce, scarceAt);
      expect(scarce.afterStart, named).toMatchObject({ refused: 0 });
      // The review threads. Events said the CI of main meanwhile.
      const late = looks(scarce).filter(({ at, by }) => at - scarceAt > 5 * MINUTE && by.split('<').includes('askGitHub'));
      expect(late.map(({ at }) => at - scarceAt <= 5 * MINUTE + 35_000), named).toEqual([true]);
    });
  });

  describe('after a day without the server (PAN-7657)', () => {
    const asked = (pattern: RegExp) => allDue.received.filter(({ what }) => pattern.test(what)).map(({ what }) => what);

    /** The start that a person has every morning. */
    it('has at most 19 looks with everything due at once, and nothing is missing for more than 60 seconds', () => {
      expect(allDue.report.automatic, namedLooks(allDue, allDueAt)).toBeLessThanOrEqual(19);
      expect(allDue.report.looks!.longestGapMs, namedLooks(allDue, allDueAt)).toBeLessThanOrEqual(60_000);
      // Not a quiet start by chance: what cannot wait did run.
      const daily = ['listClosedByReferenceIssues', 'listVerifyingOnMainIssues', 'askMembership', 'readBranchRuns', 'fetchGitHubIssuePiece'];
      expect(daily.filter((by) => !looks(allDue).some((look) => look.by.split('<').includes(by))), namedLooks(allDue, allDueAt)).toEqual([]);
    });

    it('asks nothing for the App and the name of the user: the last known answers count for 10 minutes', () => {
      expect([allDue, allDueWithMerge].flatMap(({ received }) => received.map(({ what }) => what))
        .filter((what) => /installations(?:\?|$)|\/installation(?:\/repositories)?(?:\?|$)|\/user(?:\?|$|\))/.test(what))).toEqual([]);
    });

    /**
     * Off for a day, and then a merge in minute 1: the start with the most to ask. It may have one look more than the
     * others, which was agreed to on 2026-12-27. Whoever makes that number grow has to ask again.
     */
    it('with a merge in minute 1 it has up to 21 looks, and nothing is missing for more than 60 seconds', () => {
      const looksThen = allDueWithMerge.report.looks!;
      const named = `${JSON.stringify(looksThen)}\n${namedLooks(allDueWithMerge, mergeAt)}`;
      expect(allDueWithMerge.report.automatic, named).toBeLessThanOrEqual(21);
      expect(looksThen.longestGapMs, named).toBeLessThanOrEqual(60_000);
      expect(allDueWithMerge.afterStart, named).toMatchObject({ refused: 0 });
    });

    it('takes over everything all the same, has the approved pull request in the merge train within 60 seconds, and says how old the number is', () => {
      expectEverythingTakenOver(allDueEnd);
      expectTrainAndMessage(allDueEnd);
      const own = allDueEnd.boards.map(({ projects }) => projects.find(({ projectKey }) => projectKey === 'r1')!);
      // One board every 15 seconds. The approval comes at 2:30.
      const approvedAt = own.findIndex(({ cars }) => cars.some(({ issueId }) => issueId === `STA-${APPROVED_PR}`)) * 15;
      expect(approvedAt).toBeGreaterThanOrEqual(150);
      expect(approvedAt).toBeLessThanOrEqual(210);
      const notices = own.flatMap((project) => project.notices).filter((notice) => notice.includes('review threads'));
      expect(notices[0]).toMatch(/^The number of open review threads is \d minutes? old\. Overdeck asks GitHub again in \d minutes?\. No merge waits for it\.$/);
      expect(own.at(-1)!.notices).toEqual([]);
    });

    it('reads no list of tickets from the beginning', () => {
      expect(asked(/\/issues\?/).filter((what) => !what.includes('since='))).toEqual([]);
    });
  });

  it('asks only the made-up GitHub, and nothing that it cannot answer', () => {
    expect(world.strays).toEqual([]);
    expect(world.unknown).toEqual([]);
  });
});
