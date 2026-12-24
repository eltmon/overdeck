import { describe, expect, it } from 'vitest';

import { epicTicketSubject, parseEpicKey } from '../../../../src/lib/epics/epic-key.js';
import { parsePullRequestRefText, pullRequestRefOf } from '../../../../src/lib/epics/pull-request-ref.js';

describe('pull request refs', () => {
  it.each([
    ['https://github.com/Acme/Web/pull/12/files?w=1', 'github.com/acme/web#12', 'github', 'https://github.com/acme/web/pull/12'],
    ['https://git.acme.test/Acme/Team/api/-/merge_requests/7#note_1', 'git.acme.test/acme/team/api!7', 'gitlab', 'https://git.acme.test/acme/team/api/-/merge_requests/7'],
    ['https://git.acme.test:8443/acme/api/merge_requests/7', 'git.acme.test:8443/acme/api!7', 'gitlab', 'https://git.acme.test:8443/acme/api/-/merge_requests/7'],
  ])('turns %s into %s and back', (address, ref, forge, canonical) => {
    expect(pullRequestRefOf(address)).toBe(ref);
    expect(parsePullRequestRefText(ref)).toMatchObject({ forge, url: canonical });
    expect(pullRequestRefOf(canonical)).toBe(ref);
  });

  it.each(['', 'hello', '#12', 'acme/web#12', 'https://github.com/acme/web/issues/12', 'https://github.com/acme/web/pull/0'])('answers null for %j', (text) => {
    expect(pullRequestRefOf(text)).toBeNull();
  });

  it.each(['', 'github.com/acme#12', 'github.com/acme/web', 'github.com/acme/web#0', 'github.com/Acme/web#1', 'ABC-12'])('reads no pull request from %j', (text) => {
    expect(parsePullRequestRefText(text)).toBeNull();
  });
});

describe('epicTicketSubject', () => {
  it.each([
    ['abc-12', 'ABC-12'], [' ABC-12 ', 'ABC-12'], ['US7', 'US7'], ['us7', 'US7'], ['Owner/Repo#7', 'owner/repo#7'],
    ['', null], ['hello', null], ['#7', null], ['a/b/c#7', null], ['owner/repo#0', null],
  ])('reads %j as %j', (text, subject) => {
    expect(epicTicketSubject(text)).toBe(subject);
  });

  it('gives an epic key its prefix', () => {
    expect(parseEpicKey('abc-12')).toMatchObject({ key: 'ABC-12', prefix: 'ABC' });
    expect(parseEpicKey('owner/repo#7')).toBeNull();
  });
});
