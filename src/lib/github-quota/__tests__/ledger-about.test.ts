/** PAN-7576: the ledger says who wanted a pulse, and what a request names. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { askPulse } from '../../github-state/pulse.js';
import { pulseWanted, pulseWantedByEvent, resetPulseAskersForTests } from '../../github-state/pulse-askers.js';
import { listIssueStatesBatched } from '../../pipeline-membership-gather.js';
import { aboutRequest, numbersOf } from '../about.js';
import { flushLedgerWrites, queueLedgerEntry, readLedgerWindow } from '../ledger.js';

let home: string;
const previousHome = process.env.OVERDECK_HOME;
/** As a door does it: the line is written when the answer is there. */
const sent = async <T>(answer: T): Promise<T> => {
  await Promise.resolve();
  queueLedgerEntry({ kind: 'call', caller: 'github-state', pool: 'user', bucket: 'graphql', cost: 1, estimated: false, outcome: 'ok' });
  return answer;
};
const pulse = (repository = 'o/r', send: () => Promise<{ data: unknown; errors: unknown }> = () => sent({ data: {}, errors: [] })) => askPulse([{ repository, openPage: 1, finishedPage: 1, numbers: [] }], send);
async function lines(): Promise<Array<string | undefined>> {
  await flushLedgerWrites();
  return readLedgerWindow(Date.now()).map(({ about }) => about);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'ledger-about-'));
  process.env.OVERDECK_HOME = home;
  resetPulseAskersForTests();
});
afterEach(async () => {
  await flushLedgerWrites();
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('the field about', () => {
  it('names all who wait for a pulse, and nobody once they have their answer', async () => {
    function boardLooks() { return pulseWanted(); }
    const answered = [boardLooks(), pulseWanted('O/R', 'the Deacon'), pulseWanted('o/other', 'somebody else')];
    await pulse();
    for (const done of answered) done();
    await pulse();
    expect(await lines()).toEqual([expect.stringMatching(/^pulse for: boardLooks.*, the Deacon$/), 'pulse for: the reader']);
  });

  it('names an event once', async () => {
    pulseWantedByEvent('o/r', 'push');
    pulseWantedByEvent('O/R', 'push');
    await pulse();
    await pulse();
    expect(await lines()).toEqual(['pulse for: event push', 'pulse for: the reader']);
  });

  it('keeps the reason of an event until a request about its repository was sent', async () => {
    pulseWantedByEvent('o/r', 'push');
    await pulse('o/other');
    await expect(pulse('o/r', () => Promise.reject(new Error('refused before it left')))).rejects.toThrow();
    await pulse();
    expect(await lines()).toEqual(['pulse for: the reader', 'pulse for: event push']);
  });

  it('names the repository only when there are several', () => {
    expect(numbersOf([{ repository: 'o/r', number: 1 }, { repository: 'O/R', number: 2 }])).toEqual(['#1', '#2']);
    expect(numbersOf([{ repository: 'o/r', number: 1 }, { repository: 'o/web', number: 1 }])).toEqual(['r#1', 'web#1']);
  });

  it('names the numbers of a question, at most 20', async () => {
    const numbers = Array.from({ length: 23 }, (_, index) => index + 1);
    const answer = JSON.stringify({ data: { repository: Object.fromEntries(numbers.map((_, index) => [`i${index}`, { state: 'OPEN' }])) } });
    await listIssueStatesBatched('o', 'r', numbers, () => sent(answer));
    expect(await lines()).toEqual([`issues: ${numbers.slice(0, 20).map((number) => `#${number}`).join(', ')} and 3 more`]);
  });

  it('is not there for a request that nobody described', async () => {
    await aboutRequest('issues', ['#1'], () => Promise.resolve());
    await sent(null);
    expect(await lines()).toEqual([undefined]);
  });
});
