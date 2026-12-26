/** PAN-7396: "GitHub did not answer" is recognised through the errors that wrap it. */
import { describe, expect, it } from 'vitest';

import { GitHubApiError } from '../../errors.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { isNoAnswer } from '../no-answer.js';
import { GitHubQuotaPausedError } from '../pause-gate.js';

const wrap = (cause: unknown, status = 0) => new GitHubApiError({ operation: 'getIssue', status, message: 'getIssue failed', cause });
const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
const networkPaused = new NetworkPausedError('api.github.com', 'offline', Date.now() + 1_000);
const quotaPaused = Object.create(GitHubQuotaPausedError.prototype) as GitHubQuotaPausedError;

describe('isNoAnswer', () => {
  it.each([
    ['a refused connection in a GitHubApiError', wrap(offline)],
    ['a call the network gate held back', wrap(networkPaused)],
    ['a quota pause', wrap(quotaPaused)],
    ['two wrappers', new Error('gather failed', { cause: wrap(offline) })],
    ["Effect's time limit", wrap({ _tag: 'TimeoutError' })],
  ])('is true for %s', (_name, error) => {
    expect(isNoAnswer(error)).toBe(true);
  });

  it.each([
    ['a 404', wrap(Object.assign(new Error('Not Found'), { status: 404, response: {} }), 404)],
    ['an answer whose status the wrapper lost', wrap(Object.assign(new Error('Not Found'), { status: 404, response: {} }))],
    ['a 500 that talks about its own connections', wrap(Object.assign(new Error('connection refused by upstream'), { status: 500, response: {} }), 500)],
    ['a gh HTTP error under a message that sounds like the network', new Error('fetch failed', { cause: { stderr: 'gh: Bad Gateway (HTTP 502)' } })],
    ['an unrelated error', new Error('bad input')],
  ])('is false for %s', (_name, error) => {
    expect(isNoAnswer(error)).toBe(false);
  });

  it('ends on a chain that loops', () => {
    const error = new Error('loop');
    error.cause = error;
    expect(isNoAnswer(error)).toBe(false);
  });
});
