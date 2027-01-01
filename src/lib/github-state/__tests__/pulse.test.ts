import { describe, expect, it } from 'vitest';

import recorded from './fixtures/pulse-recorded.json' with { type: 'json' };
import { askPulse, estimatedPulseCost, pulseQuery, type PulseAnswer, type PulseTarget } from '../pulse.js';
import { messageOf, TOO_BIG } from '../read-errors.js';
import type { RepoState } from '../reader-state.js';
import { settleFacts } from '../repo-state-parts.js';

const target = (over: Partial<PulseTarget> = {}): PulseTarget => ({ repository: 'o/r', openPage: 30, finishedPage: 5, numbers: [], ...over });
const pr = (over: object = {}) => ({
  number: 7, state: 'OPEN', title: 't', isDraft: false, updatedAt: '2026-12-25T11:00:00Z', mergedAt: null, closedAt: null, headRefName: 'feature/pan-7',
  headRefOid: 'sha-7', baseRefName: 'main', isCrossRepository: false, author: { __typename: 'User', login: 'octo' }, mergeCommit: null, mergeable: 'MERGEABLE',
  reviewDecision: null, reviewRequests: { totalCount: 0 }, headRef: { target: { oid: 'sha-7', statusCheckRollup: { state: 'SUCCESS' } } }, ...over,
});
const repository = (nodes: unknown[], over: object = {}) => ({
  issues: { nodes: [{ updatedAt: '2026-12-25T10:00:00Z' }] }, branch: { name: 'main', target: { oid: 'main-1', statusCheckRollup: { state: 'EXPECTED' } } },
  open: { totalCount: nodes.length, nodes }, finished: { nodes: [] }, ...over,
});
const ask = async (data: unknown, errors: unknown[] = [], targets = [target()]) => askPulse(targets, async () => ({ data, errors }));

describe('the pulse (PAN-7396)', () => {
  it('costs about 9 points for 27 new repositories, and 2 once their size is known', () => {
    const many = (openPage: number) => Array.from({ length: 27 }, () => target({ openPage }));
    expect(estimatedPulseCost(many(30))).toBe(9);
    expect(estimatedPulseCost(many(6))).toBe(2);
  });

  it('asks for no check rows, and stays a small upload', () => {
    const query = pulseQuery(Array.from({ length: 27 }, (_, index) => target({ repository: `owner/repository-${index}`, numbers: [1], ciBranch: 'dev' })));
    expect(query).not.toMatch(/contexts|checkSuites|checkRuns/);
    expect(query.length).toBeLessThan(12_000);
  });

  it('asks only the finished ones for their body, at the same price (PAN-8314)', () => {
    const targets = [target({ numbers: [1], ciBranch: 'dev' }), target({ short: true }), target({ own: { branches: ['feature/pan-1'] } })];
    const query = pulseQuery(targets);
    expect(query.match(/\bbody\b/g)).toHaveLength(2);
    expect(query.match(/ finished:pullRequests\([^)]*\)\{nodes\{\.\.\.P body\}\}/g)).toHaveLength(2);
    // 3 connections each, 30 open and 1 by number, and for the own part 30, 51 and 6 of its branch.
    expect(estimatedPulseCost(targets)).toBe(Math.round((34 + 3 + 33 + 51 + 6) / 100));
  });

  it('keeps the reference lines of a body, and says nothing without one (PAN-8314)', async () => {
    const finished = (number: number, over: object) => pr({ number, state: 'MERGED', mergeCommit: { oid: 'm' }, ...over });
    const [result] = await ask({ r0: repository([pr()], { finished: { nodes: [
      finished(1, { body: 'A text.\n\nPart of #8314' }), finished(2, { body: '' }), finished(3, { body: `Closes #3 ${'x'.repeat(2_000)}` }), finished(4, {}), finished(5, { body: null }),
    ] } }) });
    const answer = (result as { answer: PulseAnswer }).answer;
    expect(answer.finished!.map(({ facts }) => ('referenceLines' in facts ? facts.referenceLines : 'not said'))).toEqual(['Part of #8314', '', null, 'not said', 'not said']);
    expect('referenceLines' in answer.open!.prs[0]!.facts).toBe(false);
  });

  describe('the short question (PAN-7683)', () => {
    const short = target({ short: true });
    const said = async (over: object, errors: unknown[] = []) => {
      const [result] = await ask({ r0: { issues: { nodes: [] }, branch: null, ...over } }, errors, [short]);
      return result!.ok ? [result.answer.newest, result.answer.openCount] : 'no answer';
    };

    it('asks for the newest pull request and the count of open ones, and names no fragment that nothing uses', () => {
      const query = pulseQuery([short]);
      expect(query).toContain('newest:pullRequests(first:1,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number updatedAt}} open:pullRequests(states:OPEN){totalCount}');
      const used = (text: string) => [...text.matchAll(/\.\.\.(\w+)/g)].map(([, name]) => name).filter((name) => name !== 'on');
      const defined = (text: string) => [...text.matchAll(/fragment (\w+) on/g)].map(([, name]) => name);
      for (const targets of [[short], [target()], [short, target()]]) expect(new Set(defined(pulseQuery(targets)))).toEqual(new Set(used(pulseQuery(targets))));
    });

    it('costs three connections', () => {
      expect(estimatedPulseCost(Array.from({ length: 100 }, () => short))).toBe(3);
    });

    it('is answered with both, or null without any pull request', async () => {
      expect(await said({ newest: { nodes: [{ number: 7, updatedAt: '2026-12-25T11:00:00Z' }] }, open: { totalCount: 1 } })).toEqual([{ number: 7, updatedAt: '2026-12-25T11:00:00Z' }, 1]);
      expect(await said({ newest: { nodes: [] }, open: { totalCount: 0 } })).toEqual([null, 0]);
    });

    it('what GitHub left out is not said, which is not 0 and not "none"', async () => {
      expect(await said({ newest: null, open: null })).toEqual([undefined, undefined]);
      expect(await said({ newest: { nodes: [null] }, open: {} })).toEqual([undefined, undefined]);
      expect(await said({ newest: { nodes: [] }, open: { totalCount: 0 } }, [{ path: ['r0', 'newest'], message: 'timeout' }, { path: ['r0', 'open', 'totalCount'], message: 'timeout' }])).toEqual([undefined, undefined]);
    });
  });

  it('a null repository is unreadable with or without an error that names it, and its neighbour is applied', async () => {
    const targets = [target(), target({ repository: 'o/a' }), target({ repository: 'o/b' })];
    const results = await ask({ r0: null, r1: repository([pr()]), r2: null }, [{ path: ['r0'], message: 'Resource not accessible' }], targets);
    expect(results.map((result) => (result.ok ? result.answer.open?.total : result.reason))).toEqual([
      'Resource not accessible', 1, 'GitHub did not answer for this repository',
    ]);
  });

  it('a part GitHub could not answer is absent, never empty', async () => {
    const [result] = await ask({ r0: repository([], { open: null, issues: null, branch: null }) }, [
      { path: ['r0', 'open'], message: 'timeout' }, { path: ['r0', 'issues'], message: 'timeout' }, { path: ['r0', 'branch'], message: 'timeout' },
    ]);
    expect(result).toEqual({ ok: true, answer: { finished: [], asked: [] } });
  });

  it('says what a repository is called now, and nothing when GitHub did not (PAN-7743)', async () => {
    expect(pulseQuery([target()])).toContain('nameWithOwner');
    const [renamed, silent] = await ask({ r0: repository([], { nameWithOwner: 'new-owner/new-name' }), r1: repository([]) }, [], [target(), target({ repository: 'o/a' })]);
    expect(renamed!.ok && renamed!.answer.nameOnGitHub).toBe('new-owner/new-name');
    expect(silent!.ok && 'nameOnGitHub' in silent!.answer).toBe(false);
  });

  it('says whether the user can push, and nothing when GitHub did not (PAN-8099)', async () => {
    const said = async (over: object) => {
      const [result] = await ask({ r0: repository([], over) });
      return result!.ok ? ('canPush' in result!.answer ? result!.answer.canPush : 'left out') : 'no answer';
    };
    for (const viewerPermission of ['ADMIN', 'MAINTAIN', 'WRITE']) expect(await said({ viewerPermission })).toBe(true);
    for (const viewerPermission of ['TRIAGE', 'READ']) expect(await said({ viewerPermission })).toBe(false);
    for (const over of [{ viewerPermission: null }, {}, { viewerPermission: 'BILLING' }]) expect(await said(over)).toBe('left out');
  });

  it('keeps that the user cannot push with the default branch, and a new permission alone is no change (PAN-8099)', () => {
    const state = { issuesChangedAt: null, defaultBranch: null, defaultBranchName: null } as unknown as RepoState;
    const answer: PulseAnswer = { asked: [], defaultBranch: { name: 'main', sha: 'main-1', rollup: 'failure' } };
    expect(settleFacts(state, { ...answer, canPush: false }, null, 1)).toBe(true);
    expect(state.defaultBranch?.value.canPush).toBe(false);
    expect(settleFacts(state, { ...answer, canPush: true }, null, 2)).toBe(false);
    expect(state.defaultBranch?.value.canPush).toBe(true);
    expect(settleFacts(state, answer, null, 3)).toBe(false);
    expect(state.defaultBranch?.value).not.toHaveProperty('canPush');
  });

  it('asks every repository for the permission in one request (PAN-8099)', async () => {
    const targets = [target(), target({ repository: 'o/a' }), target({ repository: 'o/b', short: true })];
    const queries: string[] = [];
    await askPulse(targets, async (query) => {
      queries.push(query);
      return { data: {}, errors: [] };
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('fragment R on Repository{nameWithOwner viewerPermission ');
    expect(queries[0]!.match(/viewerPermission/g)).toHaveLength(1);
    expect(queries[0]!.match(/\{\.\.\.R /g)).toHaveLength(targets.length);
  });

  it('says the workflows of the default branch, null without any, and nothing when GitHub did not (PAN-7477)', async () => {
    const said = async (over: object, errors: unknown[] = []) => {
      const [result] = await ask({ r0: repository([], over) }, errors);
      return result!.ok ? result.answer.workflows : 'no answer';
    };
    expect(await said({ workflows: { oid: 'tree-1' } })).toBe('tree-1');
    expect(await said({ workflows: null })).toBeNull();
    expect(await said({ workflows: null }, [{ path: ['r0', 'workflows'], message: 'timeout' }])).toBeUndefined();
    expect(await said({})).toBeUndefined();
    expect(pulseQuery([target()])).toContain('workflows:object(expression:"HEAD:.github/workflows"){oid}');
  });

  it('says the date of the newest commit of a branch, and nothing when GitHub did not (PAN-7680)', async () => {
    const said = async (target: object) => {
      const [result] = await ask({ r0: repository([], { branch: { name: 'main', target } }) });
      return result!.ok ? result.answer.defaultBranch : 'no answer';
    };
    const commit = { oid: 'main-1', statusCheckRollup: null };
    expect(await said({ ...commit, committedDate: '2026-12-25T10:00:00Z' })).toEqual({ name: 'main', sha: 'main-1', rollup: 'none', committedAt: '2026-12-25T10:00:00Z' });
    expect(await said(commit)).toEqual({ name: 'main', sha: 'main-1', rollup: 'none' });
    expect(pulseQuery([target()])).toContain('fragment B on Ref{name target{...C ...on Commit{committedDate}}}');
  });

  it('a field that failed under a PR says nothing about its checks, review or mergeability', async () => {
    const [result] = await ask({ r0: repository([pr({ headRef: { target: { oid: 'sha-7', statusCheckRollup: null } }, reviewDecision: null })]) }, [
      { path: ['r0', 'open', 'nodes', 0, 'headRef', 'target', 'statusCheckRollup'], message: 'Resource not accessible by personal access token' },
    ]);
    const row = result!.ok ? result.answer.open!.prs[0]! : null;
    expect(row?.rollup).toBeUndefined();
    expect(row?.facts).not.toHaveProperty('mergeable');
    expect(row?.facts).not.toHaveProperty('reviewDecision');
  });

  it('a rollup of another commit than the PR\'s head is not the PR\'s', async () => {
    const [result] = await ask({ r0: repository([pr({ headRefOid: 'sha-8' }), pr({ headRef: null }), pr({ headRef: { target: { oid: 'sha-7', statusCheckRollup: null } } })]) });
    expect(result!.ok && result.answer.open!.prs.map((row) => row.rollup)).toEqual([undefined, undefined, 'none']);
  });

  it('an answer that GitHub cut short at its limit is no answer, whatever else it holds (PAN-7683)', async () => {
    const targets = [target(), target({ repository: 'o/a' })];
    await expect(ask({ r0: repository([pr()]), r1: null }, [{ path: ['r1'], message: 'Resource limits for this query exceeded.' }], targets)).rejects.toThrow('Resource limits for this query exceeded');
  });

  describe('real answers of GitHub (PAN-7683)', () => {
    const askRecorded = (kind: 'whole' | 'short' | 'large') => ask(recorded[kind].data, recorded[kind].errors, recorded.repositories.map((name) => target({ repository: name, short: kind === 'short' })));
    const common = { nameOnGitHub: expect.stringContaining('/'), issuesChangedAt: expect.stringMatching(/Z$/), defaultBranch: { name: expect.any(String), sha: expect.stringMatching(/^[0-9a-f]{40}$/), rollup: expect.any(String), committedAt: expect.stringMatching(/Z$/) }, asked: [] };

    it('a whole one gives every part', async () => {
      const results = await askRecorded('whole');
      for (const result of results) {
        expect(result).toMatchObject({ ok: true, answer: { ...common, open: { total: expect.any(Number) } } });
        const { open, finished, workflows } = (result as Extract<typeof result, { ok: true }>).answer;
        expect([open!.prs.length, finished!.length]).toEqual([3, 3]);
        expect([...open!.prs, ...finished!].every(({ facts }) => facts.number > 0 && Boolean(facts.updatedAt))).toBe(true);
        expect(workflows).not.toBeUndefined();
      }
    });

    it('a short one gives every part, and no list', async () => {
      const results = await askRecorded('short');
      for (const result of results) {
        expect(result).toMatchObject({ ok: true, answer: { ...common, newest: { number: expect.any(Number), updatedAt: expect.stringMatching(/Z$/) }, openCount: expect.any(Number) } });
        expect((result as Extract<typeof result, { ok: true }>).answer).not.toHaveProperty('open');
        expect((result as Extract<typeof result, { ok: true }>).answer).not.toHaveProperty('finished');
      }
    });

    it('one with the limit error is refused as too large', async () => {
      const refusal = await askRecorded('large').catch((error: unknown) => error);
      expect(messageOf(refusal)).toMatch(/^the pulse was too large/);
      expect(messageOf(refusal)).toMatch(TOO_BIG);
    });
  });

  it('no data at all is an error, not 27 empty repositories', async () => {
    await expect(ask(null, [{ message: 'Something went wrong' }])).rejects.toThrow('Something went wrong');
  });
});
