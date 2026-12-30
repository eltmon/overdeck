/** PAN-7807: which project a ticket belongs to when several projects share its prefix. */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { projectKeyForIssue } from '../../components/mobile/mobileProjects';
import { homeOfIssue, isHomedElsewhere, issueOfTrackerUrl, saveIssueHomes, useIssueHomes, type IssueHomes } from '../issueHomes';

vi.mock('../wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json' })) }));

const PROJECTS = [
  { key: 'analytics', path: '/a', issuePrefixes: ['ACME'], linearTeam: 'ACME' },
  { key: 'monolith', path: '/m', issuePrefixes: ['ACME', 'MONO'], linearTeam: 'ACME' },
  { key: 'rally', path: '/r', issuePrefixes: ['US'] },
];
const HOMES: IssueHomes = {
  shared: { ACME: [{ key: 'analytics', name: 'Analytics' }, { key: 'monolith', name: 'Monolith' }] },
  homes: { 'ACME-1': 'analytics', 'ACME-2': 'monolith' },
};

afterEach(() => vi.unstubAllGlobals());

const OWN = [
  { key: 'overdeck', path: '/o', issuePrefixes: ['PAN'], linearTeam: 'PAN', githubRepo: 'eltmon/overdeck', tracker: 'github', issueTracker: 'github' },
  { key: 'myn', path: '/m', issuePrefixes: ['MIN', 'T2OOSDP'], linearTeam: 'MIN', tracker: 'linear', issueTracker: 'linear' },
  { key: 'abc', path: '/b', issuePrefixes: ['ABC'], linearTeam: 'ABC', tracker: 'jira', issueTracker: 'jira', jiraSite: 'https://host.example/jira' },
];

describe('issueOfTrackerUrl', () => {
  it('own-issue-address.ac1: names the own issue of a GitHub, a Linear and a Jira address', () => {
    expect([
      'https://github.com/eltmon/overdeck/issues/8020',
      'https://linear.app/mindyournow/issue/MIN-663/title',
      'https://linear.app/mindyournow/issue/T2OOSDP-4',
      'https://host.example/jira/browse/ABC-12',
    ].map((url) => issueOfTrackerUrl(url, OWN, undefined))).toEqual(['PAN-8020', 'MIN-663', 'T2OOSDP-4', 'ABC-12']);
  });

  it('own-issue-address.ac2: names none for a foreign, comment or pull request address, and none without the projects', () => {
    expect([
      'https://github.com/other/repo/issues/1',
      'https://other.example/jira/browse/ABC-12',
      'https://github.com/eltmon/overdeck/pull/1',
      'https://github.com/eltmon/overdeck/issues/1#issuecomment-1',
      'https://linear.app/mindyournow/issue/MIN-663#comment-1',
      'https://host.example/jira/browse/ABC-12?focusedCommentId=1',
      'https://example.com/',
    ].map((url) => issueOfTrackerUrl(url, OWN, undefined))).toEqual(Array(7).fill(null));
    expect(issueOfTrackerUrl('https://github.com/eltmon/overdeck/issues/8020', undefined, undefined)).toBeNull();
  });

  it('own-issue-address.ac3: names a ticket of a shared prefix only in the repository of its home', () => {
    const projects = [
      { key: 'analytics', path: '/a', issuePrefixes: ['ACME'], githubRepo: 'acme/analytics', issueTracker: 'github' },
      { key: 'monolith', path: '/m', issuePrefixes: ['ACME'], githubRepo: 'acme/monolith', issueTracker: 'github' },
    ];
    const url = 'https://github.com/acme/monolith/issues/2';
    expect(issueOfTrackerUrl(url, projects, HOMES)).toBe('ACME-2');
    expect(issueOfTrackerUrl('https://github.com/acme/monolith/issues/1', projects, HOMES)).toBeNull();
    expect(issueOfTrackerUrl('https://github.com/acme/monolith/issues/3', projects, HOMES)).toBeNull();
    expect(issueOfTrackerUrl(url, projects, undefined)).toBeNull();
  });
});

describe('homeOfIssue', () => {
  it('choose-homes-ui.ac3: gives each ticket of a shared prefix its own home, and none to a homeless one', () => {
    expect(['ACME-1', 'acme-2', 'ACME-3'].map((id) => homeOfIssue(id, PROJECTS, HOMES))).toEqual(['analytics', 'monolith', undefined]);
    expect(['ACME-1', 'acme-2', 'ACME-3'].map((id) => projectKeyForIssue(id, PROJECTS, HOMES))).toEqual(['analytics', 'monolith', null]);
  });

  it('names no project for a shared prefix until the homes are read', () => {
    expect(homeOfIssue('ACME-1', PROJECTS, undefined)).toBeUndefined();
  });

  it('gives a prefix of one project to that project without any homes', () => {
    expect(['MONO-4', 'US123', 'PAN-1', 'MONO'].map((id) => homeOfIssue(id, PROJECTS, undefined))).toEqual(['monolith', 'rally', undefined, undefined]);
  });

  it('takes the first project when the server says the prefix is not shared', () => {
    // A prefix made from a project key is listed too, but it does not make the prefix shared.
    expect(homeOfIssue('ACME-1', PROJECTS, { shared: {}, homes: {} })).toBe('analytics');
  });
});

it('isHomedElsewhere is true only for a ticket whose home is another project', () => {
  expect(['ACME-1', 'ACME-2', 'ACME-3', 'MONO-1'].map((id) => isHomedElsewhere(id, 'monolith', HOMES))).toEqual([true, false, false, false]);
  expect(isHomedElsewhere('ACME-1', 'monolith', undefined)).toBe(false);
});

describe('useIssueHomes', () => {
  const read = (projects: typeof PROJECTS) => {
    const fetchMock = vi.fn(async () => Response.json({ ...HOMES, tickets: {} }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    return { fetchMock, ...renderHook(() => useIssueHomes(projects), { wrapper }) };
  };

  it('asks the server only when two projects list one prefix', async () => {
    const alone = read(PROJECTS.slice(1));
    await Promise.resolve();
    expect(alone.fetchMock).not.toHaveBeenCalled();

    const shared = read(PROJECTS);
    await waitFor(() => expect(shared.result.current?.homes['ACME-1']).toBe('analytics'));
    expect(shared.fetchMock).toHaveBeenCalledWith('/api/issue-homes');
  });
});

describe('saveIssueHomes', () => {
  it('returns the results also when no home was saved, and throws the error of any other refusal', async () => {
    const results = { 'ACME-1': { saved: false, error: 'no' } };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results }, { status: 409 })));
    expect(await saveIssueHomes({ 'ACME-1': 'monolith' })).toEqual(results);

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'not allowed' }, { status: 403 })));
    await expect(saveIssueHomes({ 'ACME-1': 'monolith' })).rejects.toThrow('not allowed');
  });
});
