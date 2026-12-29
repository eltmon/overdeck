/** PAN-7807: which project a ticket belongs to when several projects share its prefix. */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { projectKeyForIssue } from '../../components/mobile/mobileProjects';
import { homeOfIssue, isHomedElsewhere, saveIssueHomes, useIssueHomes, type IssueHomes } from '../issueHomes';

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
