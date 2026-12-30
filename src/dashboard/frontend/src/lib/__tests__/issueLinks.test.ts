import { afterEach, describe, expect, it } from 'vitest';

import { githubCompareUrl, isSamePage, issueCodeRepository, setIssueRepositories, trackerIssueUrl } from '../issueLinks';

describe('githubCompareUrl (PAN-5246)', () => {
  it('githubCompareUrl builds the compare link for a GitHub issue URL', () => {
    expect(githubCompareUrl('https://github.com/eltmon/overdeck/issues/1661', 'feature/pan-1661'))
      .toBe('https://github.com/eltmon/overdeck/compare/main...feature%2Fpan-1661?expand=1');
  });

  it('returns null for a non-GitHub tracker URL and for null', () => {
    expect(githubCompareUrl('https://linear.app/acme/issue/MIN-1', 'feature/min-1')).toBeNull();
    expect(githubCompareUrl(null, 'feature/pan-1')).toBeNull();
  });
});

describe('a project whose tickets are in another repository than its code (PAN-8020)', () => {
  const split = { issuePrefixes: ['ABC', 'AB2'], githubRepo: 'o/code', issuesRepo: 'o/tickets' };
  afterEach(() => setIssueRepositories([]));
  const compare = (id: string) => githubCompareUrl(trackerIssueUrl(id), `feature/${id.toLowerCase()}`, issueCodeRepository(id));

  it('links the ticket in the one and a new pull request in the other', () => {
    setIssueRepositories([split]);
    expect(trackerIssueUrl('ABC-12')).toBe('https://github.com/o/tickets/issues/12');
    expect(trackerIssueUrl('AB2-12')).toBe('https://github.com/o/tickets/issues/12');
    expect(trackerIssueUrl('ABC-12', 'https://x/1')).toBe('https://x/1');
    expect(compare('ABC-12')).toBe('https://github.com/o/code/compare/main...feature%2Fabc-12?expand=1');
  });

  it('comes before the fixed map, and changes no link of another project', () => {
    setIssueRepositories([split, { issuePrefixes: ['PAN'], githubRepo: 'me/fork', issuesRepo: null }, { issuePrefixes: ['OTH'], githubRepo: 'o/other', issuesRepo: null }]);
    expect(trackerIssueUrl('PAN-1')).toBe('https://github.com/eltmon/overdeck/issues/1');
    expect(compare('PAN-1')).toBe('https://github.com/eltmon/overdeck/compare/main...feature%2Fpan-1?expand=1');
    expect(trackerIssueUrl('OTH-1')).toBeNull();
    setIssueRepositories([{ issuePrefixes: ['PAN'], githubRepo: 'eltmon/overdeck', issuesRepo: 'eltmon/private' }]);
    expect(trackerIssueUrl('PAN-1')).toBe('https://github.com/eltmon/private/issues/1');
  });

  it('links nothing when the repository is not known', () => {
    setIssueRepositories([{ ...split, issuesRepo: '' }]);
    expect(trackerIssueUrl('ABC-12')).toBeNull();
    // Two projects share the prefix and the tickets, but not the code.
    setIssueRepositories([split, { ...split, githubRepo: 'o/api' }]);
    expect(trackerIssueUrl('ABC-12')).toBe('https://github.com/o/tickets/issues/12');
    expect(compare('ABC-12')).toBeNull();
  });
});

describe('isSamePage (PAN-8089)', () => {
  const page = 'https://github.com/eltmon/overdeck/issues/1';

  it.each([
    page, `${page}/`, `${page}#issuecomment-5`, `${page}?tab=1`, 'https://GitHub.com/Eltmon/Overdeck/issues/1',
  ])('takes %s for the page of the issue', (link) => {
    expect(isSamePage(link, page)).toBe(true);
  });

  it.each([
    'https://github.com/eltmon/overdeck/pull/1', 'https://github.com/eltmon/overdeck/issues/11',
    'http://github.com/eltmon/overdeck/issues/1', 'https://example.test/eltmon/overdeck/issues/1', 'not a link',
  ])('takes %s for another page', (link) => {
    expect(isSamePage(link, page)).toBe(false);
  });

  it('is false without a page of the issue', () => {
    expect(isSamePage(page, null)).toBe(false);
  });
});
