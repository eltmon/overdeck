/** PAN-8036: the names of the pull requests of one issue. */
import { describe, expect, it } from 'vitest';
import { pullRequestNames } from './pullRequestNames';

const github = (repository: string, number: number) => `https://github.com/${repository}/pull/${number}`;
const gitlab = (repository: string, number: number) => `https://gitlab.example.com/${repository}/-/merge_requests/${number}`;

describe('pullRequestNames', () => {
  it.each<[string, string[], string[]]>([
    ['nothing for nothing', [], []],
    ['the number alone for one', [github('acme/api', 12)], ['#12']],
    ['the sign of GitLab for one', [gitlab('group/sub/api', 12)], ['!12']],
    ['the repository and the number for several, in their order', [gitlab('group/sub/web', 3), github('acme/api', 12)], ['web !3', 'api #12']],
    ['the whole path when two repositories end alike', [github('acme/api', 1), github('other/api', 2), github('acme/web', 3)], ['acme/api #1', 'other/api #2', 'web #3']],
    ['the short name for two of the same repository', [github('acme/api', 1), github('acme/api', 2)], ['api #1', 'api #2']],
    ['the address when it is no pull request', ['https://example.com/x', github('acme/api', 2)], ['https://example.com/x', 'api #2']],
  ])('gives %s', (_name, urls, names) => {
    expect(pullRequestNames(urls)).toEqual(names);
  });
});
