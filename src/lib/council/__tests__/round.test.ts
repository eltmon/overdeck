/** PAN-7669 WI-4: a further round, over stored facts and fake workers. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerListing } from '../../agents/worker/list.js';
import type { WorkerReport } from '../../agents/worker/report.js';
import { readRounds, writeCouncil, type CouncilFacts } from '../home.js';
import { startRound, type RoundDeps } from '../round.js';
import { readMembers, waitForCouncil } from '../run.js';

const ID = '20261227-0a1b';
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'council-round-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

/** A council of three; `reports` gives each letter's reports so far. */
async function council(reports: Record<string, string[]>, kind: CouncilFacts['kind'] = 'question') {
  const facts: CouncilFacts = {
    id: ID, issueId: 'PAN-9', projectKey: 'overdeck', title: 't', kind, score: false, parentId: null,
    tree: '/tree', commits: { '.': 'abc' }, briefSha256: 'x', createdAt: '2026-12-27T10:00:00.000Z',
    members: [
      { letter: 'A', model: 'claude-x', maker: 'Anthropic', harness: 'claude-code', reason: 'r' },
      { letter: 'B', model: 'gpt-x', maker: 'OpenAI', harness: 'codex', reason: 'r' },
      { letter: 'C', model: 'glm-x', maker: 'Z.AI', harness: 'claude-code', reason: 'r' },
    ],
  };
  await writeCouncil(facts, 'prompt');
  const stopped = new Set<string>();
  const idOf = (letter: string) => `worker-${letter}`;
  const deps = {
    listWorkers: async () => facts.members.map(({ letter }) => {
      const bodies = reports[letter] ?? [];
      const latestReport: WorkerReport | null = bodies.length > 0 ? { seq: bodies.length, at: 'now', status: 'done', body: bodies.at(-1)! } : null;
      return { id: idOf(letter), facts: { name: `council-${ID}-${letter}` }, latestReport } as WorkerListing;
    }),
    getAgentState: (id: string) => ({ harness: 'codex', model: 'm', status: stopped.has(id) ? 'stopped' : 'running' }) as ReturnType<NonNullable<RoundDeps['getAgentState']>>,
    isAlive: async (id: string) => (stopped.has(id) ? { alive: false as const, reason: 'no-session' as const } : { alive: true as const, paneAlive: true as const }),
    idleAgeMs: () => null,
    lastMessage: async () => null,
    treeExists: async () => true,
    moveTree: vi.fn(async () => 'def456'),
    messageAgent: vi.fn(async (_id: string, _text: string) => ({ delivered: true, queuedToMail: false })),
    waitForWorkerReport: vi.fn(async () => ({ kind: 'timeout' as const })),
  } satisfies RoundDeps;
  const textTo = (letter: string) => deps.messageAgent.mock.calls.filter(([id]) => id === idOf(letter)).at(-1)?.[1];
  return { facts, deps, reports, stop: (letter: string) => stopped.add(idOf(letter)), textTo };
}

const THREE = () => ({ A: ['answer one'], B: ['answer two'], C: ['answer three'] });

describe('startRound', () => {
  it('hides model names and the member\'s own answer', async () => {
    const { facts, deps, textTo } = await council(THREE());
    expect(await startRound(facts, { brief: 'Look at the queue.' }, deps)).toMatchObject({ round: { n: 2 }, asked: ['A', 'B', 'C'], problems: [] });
    expect(textTo('B')).toMatch(/Look at the queue\.[\s\S]*## Answer A\n[\s\S]*answer one[\s\S]*## Answer C\n[\s\S]*answer three/);
    expect(textTo('B')).not.toContain('answer two');
    for (const letter of ['A', 'B', 'C']) {
      expect(textTo(letter)).not.toMatch(/claude|gpt|glm|anthropic|openai|z\.ai/i);
    }
  });

  it('refuses while one works, and sends nothing', async () => {
    const { facts, deps } = await council({ A: ['one'], C: ['three'] });
    await expect(startRound(facts, {}, deps)).rejects.toThrow('B is still working');
    expect(deps.messageAgent).not.toHaveBeenCalled();
    expect(await readRounds(ID)).toEqual([]);
  });

  it('stops a question after two rounds and a review after three', async () => {
    for (const [kind, further] of [['question', 1], ['review', 2]] as const) {
      const { facts, deps, reports } = await council(THREE(), kind);
      for (let round = 0; round < further; round += 1) {
        await startRound(facts, {}, deps);
        for (const letter of ['A', 'B', 'C'] as const) reports[letter]!.push('again');
      }
      await expect(startRound(facts, {}, deps)).rejects.toThrow(`A ${kind} gets at most ${further + 1} rounds.`);
      rmSync(join(home, 'councils'), { recursive: true });
    }
  });

  it('does not wake a stopped member, and marks its earlier answer', async () => {
    const { facts, deps, reports, stop, textTo } = await council(THREE(), 'review');
    stop('C');
    expect((await startRound(facts, {}, deps)).asked).toEqual(['A', 'B']);
    expect(textTo('C')).toBeUndefined();
    expect(textTo('A')).toContain('## Answer C\n');
    reports.A!.push('new one');
    reports.B!.push('new two');
    expect((await readMembers(facts, deps)).map(({ letter, earlier, answer }) => [letter, earlier, answer?.body])).toEqual([
      ['A', false, 'new one'], ['B', false, 'new two'], ['C', true, 'answer three'],
    ]);
    await startRound(facts, {}, deps);
    expect(textTo('A')).toContain('## Answer C (from an earlier round)');
  });

  it('waits only for newer reports', async () => {
    const { facts, deps, reports } = await council(THREE());
    await startRound(facts, {}, deps);
    reports.A!.push('new one');
    expect((await waitForCouncil(facts, { timeoutMs: 1 }, deps)).map(({ state, answer }) => [state, answer?.body])).toEqual([
      ['answered', 'new one'], ['working', undefined], ['working', undefined],
    ]);
    expect(deps.waitForWorkerReport.mock.calls).toEqual([
      ['worker-B', { afterSeq: 1, timeoutMs: 1 }], ['worker-C', { afterSeq: 1, timeoutMs: 1 }],
    ]);
  });

  it('keeps the earlier answer of a member the message did not reach, and takes back a round that reached nobody', async () => {
    const { facts, deps } = await council(THREE());
    deps.messageAgent.mockResolvedValue({ delivered: false, queuedToMail: false, reason: 'a dialog is open' } as never);
    await expect(startRound(facts, {}, deps)).rejects.toThrow(/No member could be asked again\.[\s\S]*a dialog is open/);
    expect(await readRounds(ID)).toEqual([]);

    deps.messageAgent.mockImplementation(async (id: string) => {
      if (id === 'worker-B') throw new Error('pane is gone');
      return { delivered: true, queuedToMail: false };
    });
    expect(await startRound(facts, {}, deps)).toMatchObject({ asked: ['A', 'C'], problems: ['B was not asked again: pane is gone'] });
    expect((await readMembers(facts, deps))[1]).toMatchObject({ state: 'answered', earlier: true });
  });

  it('moves the tree of a review and names the commit, but not of a question', async () => {
    const review = await council(THREE(), 'review');
    expect((await startRound(review.facts, { at: 'HEAD~1' }, review.deps)).round.commit).toBe('def456');
    expect(review.textTo('A')).toContain('now shows commit def456');
    rmSync(join(home, 'councils'), { recursive: true });
    const question = await council(THREE());
    await expect(startRound(question.facts, { at: 'HEAD~1' }, question.deps)).rejects.toThrow('--at moves the tree of a review');
  });

  it('refuses without a tree, with fewer than two answers, or with nobody running', async () => {
    const { facts, deps, reports, stop } = await council(THREE());
    await expect(startRound(facts, {}, { ...deps, treeExists: async () => false })).rejects.toThrow('is gone');
    for (const letter of ['A', 'B', 'C']) stop(letter);
    await expect(startRound(facts, {}, deps)).rejects.toThrow('No member is still running');
    delete (reports as Partial<typeof reports>).A;
    delete (reports as Partial<typeof reports>).B;
    await expect(startRound(facts, {}, deps)).rejects.toThrow('at least two answers');
  });
});
