/** PAN-7679 WI-2: the keys behind the claims, and when the page reports. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALL_PROJECTS_KEY, NO_PROJECT_KEY, type RegisteredProjectLite } from '../../components/CommandDeck/projectsData';
import { homeOfIssue } from '../issueHomes';
import { createOpenReporter, forgetInput, openProjectKeys, workspaceClaim, type OpenBody, type OpenReporter } from '../openProjects';

const PROJECTS: RegisteredProjectLite[] = [
  { key: 'od-registry', name: 'overdeck', path: '/p/od', issuePrefixes: ['PAN', 'OVD'], linearTeam: 'PAN' },
  // Its key is the name of the project above.
  { key: 'overdeck', name: 'Old deck', path: '/p/old', linearTeam: 'OLD' },
  { key: 'myn', path: '/p/myn', issuePrefixes: ['MIN'] },
];

describe('openProjectKeys', () => {
  it('finds a deck by its deck key first, then by its registry key', () => {
    expect(openProjectKeys([{ deck: 'overdeck' }], PROJECTS)).toEqual(['od-registry']);
    expect(openProjectKeys([{ deck: 'od-registry' }], PROJECTS)).toEqual(['od-registry']);
    expect(openProjectKeys([{ deck: 'myn' }], PROJECTS)).toEqual(['myn']);
  });

  it('names nothing for All projects, No project and what is not registered', () => {
    expect(openProjectKeys([
      { deck: ALL_PROJECTS_KEY }, { deck: NO_PROJECT_KEY }, { project: 'gone' }, { issue: 'XYZ-1' }, { conversation: { cwd: '/tmp' } }, { conversation: { projectKey: 'gone' } },
    ], PROJECTS)).toEqual([]);
  });

  it('joins the claims, sorted, each project once', () => {
    expect(openProjectKeys([{ project: 'overdeck' }, { issue: 'min-4' }, { conversation: { cwd: '/p/myn/src' } }, { conversation: { projectKey: 'od-registry', cwd: '/p/myn' } }], PROJECTS))
      .toEqual(['myn', 'od-registry', 'overdeck']);
  });

  it('names at most 20 projects', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ key: `p${i}`, path: `/p/${i}` }));
    expect(openProjectKeys(many.map(({ key }) => ({ project: key })), many)).toHaveLength(20);
  });
});

it('choose-homes-ui.ac3: a claimed ticket of a shared prefix opens its home, and a homeless one no project (PAN-7807)', () => {
  const sharers = [{ key: 'analytics', path: '/a', issuePrefixes: ['ACME'] }, { key: 'monolith', path: '/m', issuePrefixes: ['ACME'] }];
  const homes = { shared: { ACME: [] }, homes: { 'ACME-2': 'monolith' } };
  expect(openProjectKeys([{ issue: 'ACME-2' }, { issue: 'ACME-3' }], sharers, homes)).toEqual(['monolith']);
});

it('homeOfIssue tries every prefix, then the team, in any case', () => {
  expect(homeOfIssue('ovd-12', PROJECTS, undefined)).toBe('od-registry');
  expect(homeOfIssue('old-3', PROJECTS, undefined)).toBe('overdeck');
  expect(homeOfIssue('PAN', PROJECTS, undefined)).toBeUndefined();
  expect(homeOfIssue('PANX-1', PROJECTS, undefined)).toBeUndefined();
});

it('workspaceClaim prefers the project over the issue', () => {
  expect(workspaceClaim({ projectId: 'myn', issueId: 'PAN-1' })).toEqual({ project: 'myn' });
  expect(workspaceClaim({ issueId: 'PAN-1' })).toEqual({ issue: 'PAN-1' });
  expect(workspaceClaim({ issueId: null })).toBeNull();
});

describe('createOpenReporter', () => {
  let sent: OpenBody[];
  let reporter: OpenReporter;
  /** The notes since the last look, without page and seq. */
  const notes = () => sent.splice(0).map(({ projects, used }) => ({ projects, used }));

  beforeEach(() => {
    vi.useFakeTimers();
    forgetInput();
    sent = [];
    reporter = createOpenReporter({ send: (body) => sent.push(body), now: Date.now });
  });
  afterEach(() => {
    reporter.stop();
    vi.useRealTimers();
  });

  it('reports a new set at once, the same set not again, and renews every 40 seconds with a higher number', () => {
    reporter.update(['a'], true);
    reporter.update(['a'], true);
    vi.advanceTimersByTime(39_999);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(40_000);
    expect(sent.map((body) => body.seq - sent[0]!.seq)).toEqual([0, 1, 2]);
    expect(new Set(sent.map((body) => body.page)).size).toBe(1);
    expect(notes()).toEqual(Array(3).fill({ projects: ['a'], used: [] }));
  });

  it('says once that a hidden page names nothing, and then stays silent', () => {
    reporter.update([], true);
    expect(notes()).toEqual([]);
    reporter.update(['a'], true);
    reporter.update(['a'], false);
    reporter.update([], false);
    vi.advanceTimersByTime(200_000);
    expect(notes()).toEqual([{ projects: ['a'], used: [] }, { projects: [], used: [] }]);
    reporter.update(['a'], true);
    expect(notes()).toEqual([{ projects: ['a'], used: [] }]);
  });

  it('reports the first use at once and later input with the next renewal', () => {
    reporter.update(['a', 'b'], true);
    notes();
    vi.advanceTimersByTime(10_000);
    reporter.input();
    expect(notes()).toEqual([{ projects: ['a', 'b'], used: ['a', 'b'] }]);
    reporter.input();
    expect(notes()).toEqual([]);
    vi.advanceTimersByTime(80_000);
    expect(notes()).toEqual([{ projects: ['a', 'b'], used: ['a', 'b'] }, { projects: ['a', 'b'], used: [] }]);
    vi.advanceTimersByTime(600_000);
    notes();
    reporter.input();
    vi.advanceTimersByTime(40_000);
    expect(notes()).toEqual([{ projects: ['a', 'b'], used: ['a', 'b'] }]);
  });

  it('counts input up to 5 seconds before the project opened, for the project that opened', () => {
    reporter.update(['a'], true);
    reporter.input();
    notes();
    vi.advanceTimersByTime(5_000);
    reporter.update(['b'], true);
    expect(notes()).toEqual([{ projects: ['b'], used: ['b'] }]);
    vi.advanceTimersByTime(1);
    reporter.update(['c'], true);
    expect(notes()).toEqual([{ projects: ['c'], used: [] }]);
  });

  it('does not count input before forgetInput', () => {
    reporter.input();
    forgetInput();
    reporter.update(['a'], true);
    expect(notes()).toEqual([{ projects: ['a'], used: [] }]);
  });

  it('sends nothing after stop, also when send stops it', () => {
    reporter.update(['a'], true);
    reporter.stop();
    reporter.input();
    reporter.update(['b'], true);
    vi.advanceTimersByTime(80_000);
    expect(sent).toHaveLength(1);
    const refused = createOpenReporter({ send: () => { sent.push({} as OpenBody); refused.stop(); }, now: Date.now });
    refused.update(['a'], true);
    vi.advanceTimersByTime(80_000);
    expect(sent).toHaveLength(2);
  });

  it('goes on counting when a second reporter takes over', () => {
    reporter.update(['a'], true);
    const next = createOpenReporter({ send: (body) => sent.push(body), now: Date.now });
    next.update(['a'], true);
    next.stop();
    expect(sent[1]!.seq).toBeGreaterThan(sent[0]!.seq);
  });
});
