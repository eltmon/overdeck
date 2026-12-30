/** PAN-8031 (WI-2) — the line of merge facts above the views of Changes, and how often its two reads ask. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DerivedIssueState } from '@overdeck/contracts';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { IssueMergeFacts } from './IssueMergeFacts';

const PR = { url: 'https://example.test/pull/7', number: 7, reviewState: 'approved', checks: 'green', mergeable: true };
const BRANCH = { name: 'feature/pan-1', aheadOfMain: 12, pushed: true };

let gitTarget: { branch: string; behind: number | null } | null;
let workspaces: unknown[];
let members: unknown[];
let generations: unknown[];
let failing: boolean;
let requests: string[];

const asked = (part: string) => requests.filter((url) => url.includes(part)).length;

beforeEach(() => {
  gitTarget = { branch: 'main', behind: 3 };
  workspaces = [{ id: 'ws-1', projectId: 'pan', kind: 'issue', issueId: 'pan-1', title: null, isArchived: false }];
  members = [];
  generations = [];
  failing = false;
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url === '/api/workspace-registry') return Response.json({ workspaces });
    if (url.endsWith('/members')) return Response.json({ issueId: 'PAN-1', home: 'overdeck', members });
    if (failing) return Response.json({ error: 'no' }, { status: 500 });
    if (url === '/api/workspace-registry/ws-1/git?fetch=0') return Response.json({ git: { branch: 'feature/pan-1', target: gitTarget } });
    if (url === '/api/merge-train/generations?view=members') return Response.json([{ projectKey: 'pan', generations }]);
    throw new Error(`Unexpected request ${url}`);
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderFacts(derived: Partial<Record<keyof DerivedIssueState, unknown>> | null, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  useDashboardStore.setState({ derivedIssueStateByIssueId: derived ? { 'PAN-1': { issueId: 'PAN-1', state: 'ready', ...derived } } : {} } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  return { client, ...render(<QueryClientProvider client={client}><IssueMergeFacts issueId="PAN-1" /></QueryClientProvider>) };
}

const facts = () => [...(screen.queryByTestId('issue-merge-facts')?.children ?? [])].map((fact) => fact.textContent);
const settled = (client: QueryClient) => waitFor(() => {
  expect(requests).toContain('/api/merge-train/generations?view=members');
  expect(client.isFetching()).toBe(0);
});

describe('IssueMergeFacts', () => {
  it('says whether it can merge, is pushed, and how far it is from its target', async () => {
    renderFacts({ pr: PR, branch: BRANCH });
    await waitFor(() => expect(facts()).toEqual(['Mergeable', '#7', 'feature/pan-1', 'Pushed', '12 commits ahead', '3 commits behind main']));
    expect(screen.getByRole('link', { name: '#7' })).toHaveAttribute('href', PR.url);
  });

  it.each([
    [false, 'Not mergeable'],
    [null, 'Mergeability unknown'],
  ])('names a pull request whose mergeable is %s', async (mergeable, text) => {
    renderFacts({ pr: { ...PR, mergeable } });
    expect(facts()[0]).toBe(text);
  });

  it('counts one commit as one, and says "Not pushed"', async () => {
    gitTarget = { branch: 'develop', behind: 1 };
    renderFacts({ branch: { ...BRANCH, aheadOfMain: 1, pushed: false } });
    await waitFor(() => expect(facts()).toEqual(['feature/pan-1', 'Not pushed', '1 commit ahead', '1 commit behind develop']));
  });

  it.each([
    [null, 'State against main unknown'],
    [0, 'up to date with main'],
  ])('says a distance of %s in words', async (behind, text) => {
    gitTarget = { branch: 'main', behind };
    renderFacts({ branch: BRANCH });
    await waitFor(() => expect(facts().at(-1)).toBe(text));
  });

  it('leaves out what is not known: no merge word without a pull request, no distance without a workspace', async () => {
    workspaces = [];
    const { client } = renderFacts({ branch: BRANCH });
    await settled(client);
    expect(facts()).toEqual(['feature/pan-1', 'Pushed', '12 commits ahead']);
    expect(asked('/git')).toBe(0);
  });

  it('says "Merged", and nothing about a branch that the forge has deleted', async () => {
    const { client } = renderFacts({ state: 'merged', pr: { ...PR, mergeable: null, merged: true }, branch: { ...BRANCH, pushed: false } });
    await settled(client);
    expect(facts()).toEqual(['Merged', '#7', 'feature/pan-1']);
    expect(asked('/git')).toBe(0);
  });

  it('uses the local review of an issue that stays on this computer, without a link or a pushed word', async () => {
    renderFacts({ staysLocal: true, pr: PR, branch: { ...BRANCH, pushed: false }, localReview: { head: 'abc', reviewState: 'approved', checks: 'green', mergeable: false, merged: false } });
    await waitFor(() => expect(facts()).toEqual(['Not mergeable', 'feature/pan-1', '12 commits ahead', '3 commits behind main']));
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('names the merge batch and the place in it', async () => {
    generations = [{ name: 'uat/pan-otter', status: 'assembled', members: ['PAN-5', 'pan-1', 'PAN-6', 'PAN-7', 'PAN-8'].map((issueId, at) => ({ issueId, mergeOrder: at + 1 })) }];
    workspaces = [];
    renderFacts(null);
    await waitFor(() => expect(facts()).toEqual(['In merge batch uat/pan-otter, 2 of 5']));
  });

  it('leaves the facts of an issue over several repositories to the tab Repositories', async () => {
    members = ['overdeck', 'web'].map((key) => ({ key, isHome: key === 'overdeck', branch: 'feature/pan-1', targetBranch: 'main' }));
    renderFacts({ pr: PR, branch: BRANCH });
    await waitFor(() => expect(screen.queryByTestId('issue-merge-facts')).toBeNull());
  });

  it('has no line when nothing is known', async () => {
    workspaces = [];
    const { client } = renderFacts(null);
    await settled(client);
    expect(screen.queryByTestId('issue-merge-facts')).toBeNull();
  });

  it('asks again 30 seconds after a read that failed, and never because it mounts', async () => {
    vi.useFakeTimers();
    failing = true;
    const { client, unmount } = renderFacts({ pr: PR, branch: BRANCH });
    await act(() => vi.advanceTimersByTimeAsync(9_000));
    unmount();
    renderFacts({ pr: PR, branch: BRANCH }, client).unmount();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    const third = renderFacts({ pr: PR, branch: BRANCH }, client);
    await act(() => vi.advanceTimersByTimeAsync(19_000));
    expect(asked('/git')).toBe(1);
    expect(asked('/generations')).toBe(1);
    // The words that need no read stay.
    expect(facts()).toEqual(['Mergeable', '#7', 'feature/pan-1', 'Pushed', '12 commits ahead']);

    failing = false;
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(asked('/git')).toBe(2);
    expect(asked('/generations')).toBe(2);
    expect(facts()).toContain('3 commits behind main');
    third.unmount();
  });
});
