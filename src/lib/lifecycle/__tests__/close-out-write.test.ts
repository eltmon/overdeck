/** PAN-7465: one request comments, closes and sets the labels. GitHub is a made-up issue that changes as it is told. */
import { beforeEach, describe, expect, it } from 'vitest';

import { githubGraphqlWrite } from '../../github-quota/graphql-write.js';
import { writeCloseOut, type CloseOutWriteDeps } from '../close-out-write.js';

const WRITE = { issueNodeId: 'I1', comment: 'Closed via close-out\n\n| 1 | row |', addLabel: 'L-out', removeLabels: ['L-verify', 'L-merged'] };
let issue: { state: string; labels: string[]; comments: string[] };
let sent: string[][];
let asked: number;
/** What GitHub refuses, by part. */
let refuses: Record<string, string>;
/** Loses the connection at this request: `before` nothing arrives, `after` all does, or only the first parts do. */
let lost: { at: number; after: 'nothing' | 'all' | number } | null;

const offline = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
const deps: CloseOutWriteDeps = {
  send: async (mutation, variables) => {
    const parts = [...mutation.matchAll(/(\w+):(\w+)\(input/g)].map(([, alias, field]) => ({ alias: alias!, field: field! }));
    sent.push(parts.map(({ alias }) => alias));
    const gone = lost?.at === sent.length ? lost.after : null;
    const data: Record<string, unknown> = {};
    const errors: Array<{ message: string; path: string[] }> = [];
    for (const { alias, field } of parts.slice(0, gone === 'nothing' ? 0 : typeof gone === 'number' ? gone : undefined)) {
      const { body, add, remove } = variables as { body: string; add: string[]; remove: string[] };
      if (refuses[alias]) { errors.push({ message: refuses[alias], path: [alias] }); data[alias] = null; continue; }
      if (field === 'addComment') issue.comments.push(body.replace(/\n/g, '\r\n'));
      if (field === 'closeIssue') issue.state = 'CLOSED';
      if (field === 'addLabelsToLabelable') issue.labels = [...new Set([...issue.labels, ...add])];
      if (field === 'removeLabelsFromLabelable') issue.labels = issue.labels.filter((label) => !remove.includes(label));
      data[alias] = field === 'closeIssue' ? { issue: { state: issue.state } } : { clientMutationId: null };
    }
    if (gone !== null) throw offline();
    return { data, errors };
  },
  ask: async () => { asked += 1; return { errors: [], data: { node: { state: issue.state, labels: { nodes: issue.labels.map((id) => ({ id })) }, comments: { nodes: issue.comments.map((body) => ({ body })) } } } }; },
};

beforeEach(() => {
  issue = { state: 'OPEN', labels: ['L-verify', 'L-merged', 'L-bug'], comments: ['earlier'] };
  sent = [];
  asked = 0;
  refuses = {};
  lost = null;
});
const done = { state: 'CLOSED', labels: ['L-bug', 'L-out'], comments: 2 };
const now = () => ({ ...issue, labels: [...issue.labels].sort(), comments: issue.comments.length });

describe('writeCloseOut (PAN-7465)', () => {
  it('comments, closes and sets the labels in one request, in this order', async () => {
    expect(await writeCloseOut(WRITE, deps)).toEqual({ closeError: null, labelError: null, commentError: null });
    expect(sent).toEqual([['comment', 'close', 'add', 'remove']]);
    expect(now()).toEqual(done);
    expect(asked).toBe(0);
  });

  it('tries a refused comment once more, and says so when the closed issue stays without it', async () => {
    refuses = { comment: 'Something went wrong' };
    expect(await writeCloseOut(WRITE, deps)).toEqual({ closeError: null, labelError: null, commentError: 'Something went wrong' });
    expect(sent).toEqual([['comment', 'close', 'add', 'remove'], ['comment']]);
    expect(now()).toEqual({ ...done, comments: 1 });
  });

  it('writes a comment that was refused only the first time', async () => {
    refuses = { comment: 'Something went wrong' };
    const send: CloseOutWriteDeps['send'] = async (mutation, variables) => {
      const answer = await deps.send(mutation, variables);
      refuses = {};
      return answer;
    };
    expect(await writeCloseOut(WRITE, { ...deps, send })).toEqual({ closeError: null, labelError: null, commentError: null });
    expect(now()).toEqual(done);
  });

  it('leaves out what there is nothing of', async () => {
    issue.labels = [];
    await writeCloseOut({ issueNodeId: 'I1', addLabel: 'L-out', removeLabels: [] }, deps);
    expect(sent).toEqual([['close', 'add']]);
  });

  it('a refused close fails, and the issue gets its labels back, so the patrol finds it again', async () => {
    refuses = { close: 'Resource not accessible' };
    expect(await writeCloseOut(WRITE, deps)).toEqual({ closeError: 'Resource not accessible', labelError: null, commentError: null });
    expect(now()).toMatchObject({ state: 'OPEN', labels: ['L-bug', 'L-merged', 'L-verify'] });
    expect(sent).toHaveLength(2);
  });

  it('says so when the labels could not be put back', async () => {
    refuses = { close: 'Resource not accessible' };
    const send: CloseOutWriteDeps['send'] = async (mutation, variables) => { if (sent.length === 1) throw new Error('HTTP 502'); return deps.send(mutation, variables); };
    expect((await writeCloseOut(WRITE, { ...deps, send })).closeError).toBe('Resource not accessible; its labels could not be put back: HTTP 502');
  });

  it.each(['add', 'remove'])('a label that is refused (%s) leaves the issue closed, and is named', async (part) => {
    refuses = { [part]: 'Label does not exist' };
    expect(await writeCloseOut(WRITE, deps)).toEqual({ closeError: null, labelError: 'Label does not exist', commentError: null });
    expect(issue.state).toBe('CLOSED');
    expect(sent).toHaveLength(1);
  });

  it.each<[string, 'nothing' | 'all' | number, string[][]]>([
    ['nothing arrived', 'nothing', [['comment', 'close', 'add', 'remove'], ['comment', 'close', 'add', 'remove']]],
    ['everything arrived', 'all', [['comment', 'close', 'add', 'remove']]],
    ['only the comment and the close arrived', 2, [['comment', 'close', 'add', 'remove'], ['add', 'remove']]],
  ])('after a lost connection where %s, there is one comment and the issue is closed', async (_, after, requests) => {
    lost = { at: 1, after };
    expect(await writeCloseOut(WRITE, deps)).toEqual({ closeError: null, labelError: null, commentError: null });
    expect(sent).toEqual(requests);
    expect(asked).toBe(1);
    expect(now()).toEqual(done);
  });

  it('fails without a second try when the connection is lost again, or GitHub refuses the whole request', async () => {
    const down: CloseOutWriteDeps = { send: async () => { sent.push([]); throw offline(); }, ask: async () => { throw offline(); } };
    expect((await writeCloseOut(WRITE, down)).closeError).toBe('fetch failed');
    expect(sent).toHaveLength(1);
    sent = [];
    expect((await writeCloseOut(WRITE, { ...deps, send: async () => { sent.push([]); throw new Error('GitHub GraphQL: HTTP 401'); } })).closeError).toBe('GitHub GraphQL: HTTP 401');
    expect([sent.length, asked]).toEqual([1, 0]);
  });
});

describe('githubGraphqlWrite', () => {
  const call = (body: unknown, status = 200, text = 'mutation{x}') => githubGraphqlWrite(text, { a: 1 }, { caller: 'lifecycle' }, {
    userToken: async () => 'token', fetchImpl: (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as typeof fetch,
  });
  it('gives what was done together with what was refused', async () => {
    expect(await call({ data: { x: null }, errors: [{ message: 'no', path: ['x'] }] })).toEqual({ data: { x: null }, errors: [{ message: 'no', path: ['x'] }] });
  });
  it('refuses a text that is not a mutation, and throws without data', async () => {
    await expect(call({ data: {} }, 200, 'query{x}')).rejects.toThrow('only writes');
    await expect(call({ data: null, errors: [{ message: 'Something went wrong' }] })).rejects.toThrow('Something went wrong');
    await expect(call('<html>', 502)).rejects.toThrow('HTTP 502');
  });
});
