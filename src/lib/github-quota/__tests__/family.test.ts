/** PAN-6698 WI-1: endpoint family and op of a GitHub call. */
import { describe, expect, it } from 'vitest';
import { familyForGhArgs, familyForRestPath, opForGhArgs, opForRestPath } from '../family.js';

describe('familyForGhArgs', () => {
  it.each([
    [['run', 'list', '--workflow', 'CI'], 'actions'],
    [['run', 'view', '123', '--log-failed'], 'actions'],
    [['api', 'repos/o/r/actions/workflows'], 'actions'],
    [['api', 'repos/o/r/commits/abc/check-runs'], 'checks'],
    [['api', 'repos/o/r/commits/abc/status'], 'checks'],
    [['api', 'graphql', '-f', 'query=query { viewer { login } }'], 'graphql'],
    [['api', '-X', 'POST', 'repos/o/r/issues/5/comments'], 'core'],
    [['api', 'search/issues', '-f', 'q=repo:o/r'], 'search'],
    [['api', '--paginate', 'repos/o/r/pulls?state=open'], 'core'],
    [['pr', 'view', '12'], 'graphql'],
    [['pr', 'checks', '12'], 'graphql'],
    [['issue', 'close', '5'], 'graphql'],
    [['repo', 'view', '--json', 'name'], 'graphql'],
    [['release', 'list'], 'graphql'],
    [['-R', 'o/r', 'run', 'list'], 'actions'],
    [['auth', 'status'], 'other'],
    [['label', 'create', 'bug'], 'other'],
  ] as const)('%j → %s', (args, family) => {
    expect(familyForGhArgs(args)).toBe(family);
  });
});

describe('familyForRestPath', () => {
  it.each([
    ['/repos/o/r/actions/runs?head_sha=abc', 'actions'],
    ['repos/o/r/actions/jobs/9/logs', 'actions'],
    ['/repos/o/r/check-runs', 'checks'],
    ['/repos/o/r/commits/abc/check-suites', 'checks'],
    ['/repos/o/r/statuses/abc', 'checks'],
    ['/search/issues?q=x', 'search'],
    ['search/code', 'search'],
    ['graphql', 'graphql'],
    ['/graphql', 'graphql'],
    ['https://api.github.com/repos/o/r/issues/5', 'core'],
    ['/rate_limit', 'core'],
    ['/repos/o/r/pulls/5/merge', 'core'],
  ] as const)('%s → %s', (path, family) => {
    expect(familyForRestPath(path)).toBe(family);
  });
});

describe('opForGhArgs', () => {
  it.each([
    [['pr', 'view', '12', '--json', 'state'], 'pr view'],
    [['run', 'list', '--workflow', 'CI'], 'run list'],
    [['-R', 'o/r', 'pr', 'checks', '5'], 'pr checks'],
    [['api', '-X', 'POST', 'repos/o/r/issues/5/comments'], 'POST repos/:o/:r/issues/:n/comments'],
    [['api', 'repos/o/r/actions/runs?head_sha=abc&per_page=20'], 'GET repos/:o/:r/actions/runs'],
    [['api', '--method', 'patch', '/repos/o/r/issues/5'], 'PATCH repos/:o/:r/issues/:n'],
    [['api', 'graphql', '-f', 'query=query { viewer { login } }'], 'POST graphql'],
    [['api', 'user', '--jq', '.login'], 'GET user'],
    [['api', 'repos/o/r/commits/0123abc0123abc0123abc0123abc0123abc0123a/check-runs'], 'GET repos/:o/:r/commits/:sha/check-runs'],
  ] as const)('%j → %s', (args, op) => {
    expect(opForGhArgs(args)).toBe(op);
  });
});

describe('opForRestPath', () => {
  it('drops the origin and the query string and defaults to GET', () => {
    expect(opForRestPath(undefined, 'https://api.github.com/repos/o/r/issues/5/labels?per_page=100'))
      .toBe('GET repos/:o/:r/issues/:n/labels');
    expect(opForRestPath('put', '/repos/o/r/pulls/7/merge')).toBe('PUT repos/:o/:r/pulls/:n/merge');
    expect(opForRestPath('POST', '/repos/{owner}/{repo}/issues/{issue_number}/comments'))
      .toBe('POST repos/:o/:r/issues/:n/comments');
  });

  it('never keeps the one-time code of a GitHub App manifest', () => {
    expect(opForRestPath('POST', '/app-manifests/abc123xyz/conversions')).toBe('POST app-manifests/:code/conversions');
    expect(opForRestPath('POST', 'https://api.github.com/app-manifests/0123abc/conversions'))
      .toBe('POST app-manifests/:code/conversions');
  });
});
