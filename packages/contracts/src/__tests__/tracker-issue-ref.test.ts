import { describe, expect, it } from 'vitest';

import { parseTrackerIssueMention, parseTrackerIssueUrl, resolveTrackerIssueId, type TrackerIssueProject } from '../tracker-issue-ref';

describe('parseTrackerIssueUrl', () => {
  it('parses a GitHub issue URL, also with a query or an empty fragment', () => {
    for (const input of [
      'https://github.com/Eltmon/Overdeck/issues/4645',
      'https://github.com/Eltmon/Overdeck/issues/4645/?notification_referrer_id=1',
      'https://github.com/Eltmon/Overdeck/issues/4645#',
    ]) {
      expect(parseTrackerIssueUrl(input), input).toEqual({ tracker: 'github', repository: 'eltmon/overdeck', number: 4645 });
    }
  });

  it('own-issue-address.ac2: a comment address is no issue address', () => {
    for (const input of [
      'https://github.com/eltmon/overdeck/issues/4645#issuecomment-1',
      'https://linear.app/mindyournow/issue/MIN-663/some-title#comment-1',
      'https://acme.atlassian.net/browse/ABC-12?focusedCommentId=1',
      'https://acme.atlassian.net/browse/ABC-12?focusedId=1&page=x',
      'https://acme.atlassian.net/browse/ABC-12#comment-1',
    ]) {
      expect(parseTrackerIssueUrl(input), input).toBeNull();
    }
  });

  it('parses a Linear key with digits', () => {
    expect(parseTrackerIssueUrl('https://linear.app/acme/issue/T2OOSDP-4')).toEqual({ tracker: 'linear', identifier: 'T2OOSDP-4' });
  });

  it('parses a Jira browse address, with the site and its path', () => {
    expect(parseTrackerIssueUrl('https://ACME.atlassian.net/browse/abc-12/')).toEqual({ tracker: 'jira', site: 'https://acme.atlassian.net', identifier: 'ABC-12' });
    expect(parseTrackerIssueUrl('http://user@host.example/jira/browse/ABC-12?atlOrigin=x')).toEqual({ tracker: 'jira', site: 'http://host.example/jira', identifier: 'ABC-12' });
    for (const input of ['acme.atlassian.net/browse/ABC-12', 'https://acme.atlassian.net/browse/ABC', 'ftp://host/browse/ABC-1', 'https://host/browse/ABC-1/edit']) {
      expect(parseTrackerIssueUrl(input), input).toBeNull();
    }
  });

  it('parses a Linear issue URL with a slug', () => {
    expect(parseTrackerIssueUrl('https://linear.app/mindyournow/issue/min-663/some-title')).toEqual({
      tracker: 'linear',
      identifier: 'MIN-663',
    });
  });

  it('rejects PR URLs, issue lists, new-issue pages and other hosts', () => {
    for (const input of [
      'https://github.com/eltmon/overdeck/pull/42',
      'https://github.com/eltmon/overdeck/issues',
      'https://github.com/eltmon/overdeck/issues/new',
      'https://github.com/eltmon/overdeck/issues/0',
      'https://gitlab.com/a/b/-/issues/3',
    ]) {
      expect(parseTrackerIssueUrl(input), input).toBeNull();
    }
  });
});

describe('parseTrackerIssueMention', () => {
  it('reads a GitHub or Linear issue also from the address of one of its comments, and no Jira address', () => {
    expect(parseTrackerIssueMention('https://github.com/eltmon/overdeck/issues/4645#issuecomment-9')).toEqual({ tracker: 'github', repository: 'eltmon/overdeck', number: 4645 });
    expect(parseTrackerIssueMention('https://linear.app/mindyournow/issue/MIN-663#comment-1')).toEqual({ tracker: 'linear', identifier: 'MIN-663' });
    expect(parseTrackerIssueMention('https://acme.atlassian.net/browse/ABC-12')).toBeNull();
  });

  it('reads no Linear key with a digit, which the chat readers cannot claim', () => {
    expect(parseTrackerIssueMention('https://linear.app/acme/issue/T2OOSDP-4')).toBeNull();
  });
});

describe('resolveTrackerIssueId', () => {
  it('resolves a GitHub URL through a github-tracked project prefix', () => {
    const ref = parseTrackerIssueUrl('https://github.com/eltmon/overdeck/issues/4645')!;
    const projects: TrackerIssueProject[] = [{ linearTeam: 'PAN', githubRepo: 'eltmon/overdeck', tracker: 'github' }];
    expect(resolveTrackerIssueId(ref, projects)).toBe('PAN-4645');
  });

  it('does not map a GitHub URL for a linear-tracked project', () => {
    const ref = parseTrackerIssueUrl('https://github.com/eltmon/lexerra/issues/1')!;
    const projects: TrackerIssueProject[] = [{ linearTeam: 'LEX', githubRepo: 'eltmon/lexerra', tracker: 'linear' }];
    expect(resolveTrackerIssueId(ref, projects)).toBeNull();
  });

  it('resolves a Linear URL only through a linear-tracked project with that prefix', () => {
    const ref = parseTrackerIssueUrl('https://linear.app/mindyournow/issue/min-663')!;
    const projects: TrackerIssueProject[] = [{ linearTeam: 'MIN', tracker: 'linear' }];
    expect(resolveTrackerIssueId(ref, projects)).toBe('MIN-663');
    expect(resolveTrackerIssueId({ tracker: 'linear', identifier: 'XYZ-1' }, projects)).toBeNull();
  });

  it('resolves only the tickets repository of a project whose code is in another one (PAN-8020)', () => {
    const split: TrackerIssueProject = { linearTeam: 'ABC', githubRepo: 'o/code', issuesRepo: 'O/Tickets', tracker: 'github' };
    const of = (repository: string, project = split) => resolveTrackerIssueId(parseTrackerIssueUrl(`https://github.com/${repository}/issues/12`)!, [project]);
    expect(of('o/tickets')).toBe('ABC-12');
    expect(of('o/code')).toBeNull();
    expect(of('o/code', { ...split, issuesRepo: null })).toBe('ABC-12');
    // The setting is wrong: nobody knows where the tickets are.
    expect(of('o/code', { ...split, issuesRepo: '' })).toBeNull();
  });

  it('ignores projects without an issue prefix and tolerates junk rows', () => {
    const ref = parseTrackerIssueUrl('https://github.com/eltmon/papers-please/issues/1')!;
    const projects = [
      { linearTeam: null, githubRepo: 'eltmon/papers-please', tracker: 'github' },
      null as never,
    ] as TrackerIssueProject[];
    expect(resolveTrackerIssueId(ref, projects)).toBeNull();
  });

  it('reads issueTracker before tracker, and tracker only when the server sends no issueTracker', () => {
    const github = parseTrackerIssueUrl('https://github.com/eltmon/lexerra/issues/1')!;
    const linear = parseTrackerIssueUrl('https://linear.app/x/issue/LEX-1')!;
    const moved: TrackerIssueProject[] = [{ linearTeam: 'LEX', githubRepo: 'eltmon/lexerra', tracker: 'linear', issueTracker: 'github' }];
    expect(resolveTrackerIssueId(github, moved)).toBe('LEX-1');
    expect(resolveTrackerIssueId(linear, moved)).toBeNull();
    expect(resolveTrackerIssueId(linear, [{ linearTeam: 'LEX', tracker: 'linear', issueTracker: null }])).toBeNull();
  });

  it('takes the first issue prefix for GitHub and any of them for Linear', () => {
    const projects: TrackerIssueProject[] = [
      { issuePrefixes: ['MONO', 'ACME'], linearTeam: 'OLD', githubRepo: 'acme/mono', tracker: 'github' },
      { issuePrefixes: ['MIN', 'T2OOSDP'], tracker: 'linear' },
    ];
    expect(resolveTrackerIssueId(parseTrackerIssueUrl('https://github.com/acme/mono/issues/7')!, projects)).toBe('MONO-7');
    expect(resolveTrackerIssueId(parseTrackerIssueUrl('https://linear.app/x/issue/T2OOSDP-4')!, projects)).toBe('T2OOSDP-4');
  });

  it('own-issue-address.ac2: resolves a Jira address only on the site of the project', () => {
    const projects: TrackerIssueProject[] = [{ linearTeam: 'ABC', tracker: 'jira', issueTracker: 'jira', jiraSite: 'https://Host.example/jira/' }];
    const resolve = (url: string) => resolveTrackerIssueId(parseTrackerIssueUrl(url)!, projects);
    expect(resolve('https://host.example/jira/browse/ABC-12')).toBe('ABC-12');
    for (const url of ['https://host.example/browse/ABC-12', 'https://other.example/jira/browse/ABC-12', 'http://host.example/jira/browse/ABC-12', 'https://host.example/jira/browse/XYZ-1']) {
      expect(resolve(url), url).toBeNull();
    }
    for (const jiraSite of [null, undefined, 'host.example/jira']) {
      expect(resolveTrackerIssueId(parseTrackerIssueUrl('https://host.example/jira/browse/ABC-12')!, [{ linearTeam: 'ABC', tracker: 'jira', jiraSite }])).toBeNull();
    }
  });

  it('own-issue-address.ac3: with homeOf, skips a GitHub project that is not the home of the ticket', () => {
    const ref = parseTrackerIssueUrl('https://github.com/acme/two/issues/1')!;
    const projects: TrackerIssueProject[] = [
      { key: 'one', linearTeam: 'ACME', githubRepo: 'acme/one', tracker: 'github' },
      { key: 'two', linearTeam: 'ACME', githubRepo: 'acme/two', tracker: 'github' },
    ];
    expect(resolveTrackerIssueId(ref, projects, () => 'two')).toBe('ACME-1');
    expect(resolveTrackerIssueId(ref, projects, () => 'one')).toBeNull();
    expect(resolveTrackerIssueId(ref, projects, () => undefined)).toBeNull();
  });
});
