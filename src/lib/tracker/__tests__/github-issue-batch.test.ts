import { describe, expect, it, vi } from 'vitest';

import { parseGhApiRead } from '../../github-quota/gh-api-fetch.js';
import { isGhRead } from '../../github-quota/run-gh.js';
import { readGitHubIssueBatch } from '../github-issue-batch.js';

const node = (number: number, extra = {}) => ({
  databaseId: number, number, title: `t${number}`, state: 'OPEN', stateReason: null, url: 'u', createdAt: 'c', updatedAt: 'u',
  author: null, assignees: { nodes: [] }, labels: { nodes: [{ name: 'in-progress' }] }, ...extra,
});
const refs = [{ owner: 'o', repo: 'a', number: 1 }, { owner: 'o', repo: 'b', number: 2 }, { owner: 'O', repo: 'A', number: 3 }];

describe('readGitHubIssueBatch (PAN-7396)', () => {
  it('asks once, with one selection per repository, and answers in order', async () => {
    const run = vi.fn(async (_query: string) => JSON.stringify({ data: { r0: { i0: node(1), i2: node(3, { state: 'CLOSED', stateReason: 'NOT_PLANNED' }) }, r1: { i1: node(2) } } }));
    const answers = await readGitHubIssueBatch(refs, run);

    expect(run).toHaveBeenCalledTimes(1);
    const query = run.mock.calls[0]![0];
    expect(query.match(/repository\(/g)).toHaveLength(2);
    const args = ['api', 'graphql', '-f', `query=${query}`];
    expect(isGhRead(args)).toBe(true);
    expect(parseGhApiRead(args)).not.toBeNull();
    expect(answers.map((answer) => answer.kind === 'found' && [answer.issue.ref, answer.issue.state, answer.issue.canonicalState]))
      .toEqual([['#1', 'in_progress', undefined], ['#2', 'in_progress', undefined], ['#3', 'closed', 'canceled']]);
  });

  it('calls an issue missing only when GitHub names that issue', async () => {
    const run = async () => JSON.stringify({
      data: { r0: { i0: null, i2: null }, r1: null },
      errors: [{ type: 'NOT_FOUND', path: ['r0', 'i0'] }, { type: 'FORBIDDEN', path: ['r0', 'i2'] }, { type: 'NOT_FOUND', path: ['r1'] }],
    });
    expect((await readGitHubIssueBatch(refs, run)).map((answer) => answer.kind)).toEqual(['not-found', 'unavailable', 'unavailable']);
  });

  it('fails when there is no data at all', async () => {
    await expect(readGitHubIssueBatch(refs, async () => '{"errors":[{}]}')).rejects.toThrow('no issue data');
  });
});
