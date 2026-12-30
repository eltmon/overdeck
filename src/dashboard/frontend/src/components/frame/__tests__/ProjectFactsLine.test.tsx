/**
 * PAN-7480 WI-4: the quiet line of project facts. The CI and deploy cases were
 * the Issues heading's (ProjectNode.test.tsx).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../lib/store';
import { ProjectFactsLine } from '../ProjectFactsLine';

type State = Parameters<typeof useDashboardStore.setState>[0];
const ci = (suite: Record<string, unknown>) => useDashboardStore.setState({ ciByProjectKey: { overdeck: {
  projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: '0123456789abcdef', updatedAt: '2026-08-04T08:10:00.000Z',
  suites: { 101: { htmlUrl: 'https://github.com/eltmon/overdeck/actions/runs/101', ...suite } },
} } } as unknown as State);

function show(props: { onlyNews?: boolean; scan?: 'waiting' | 'failed'; keptAt?: string } = {}, mode?: 'app' | 'none') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(['github-identities'], { ghLogin: null, appSlug: null, owners: mode
    ? [{ owner: 'eltmon', projects: [{ key: 'overdeck', name: 'overdeck', repo: 'eltmon/overdeck', mode, actor: 'overdeck-agent', detail: 'why' }] }] : [] });
  return render(<QueryClientProvider client={client}><ProjectFactsLine projectKey="overdeck" {...props} /></QueryClientProvider>);
}

beforeEach(() => {
  useDashboardStore.setState({ ciByProjectKey: {}, deployByProjectKey: {} });
  // A failed CI asks for the news (PAN-8099).
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ asOf: 1, projects: [] })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useDashboardStore.setState({ ciByProjectKey: {}, deployByProjectKey: {} }); });

describe('ProjectFactsLine', () => {
  it('has no line without a fact', () => {
    const { container } = show();
    expect(container).toBeEmptyDOMElement();
  });

  it('at rest shows CI and the identity in the menu, and nothing in the Issues pane', () => {
    ci({ status: 'completed', conclusion: 'success' });
    show({}, 'app');
    expect(screen.getByTestId('project-ci-chip')).toHaveTextContent('CI');
    expect(screen.getByTestId('project-identity-chip')).toHaveTextContent('eltmon · overdeck-agent');
    cleanup();
    const { container } = show({ onlyNews: true }, 'app');
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ['CI that runs', { status: 'in_progress', conclusion: null }, 'CI 0/1'],
    ['CI that failed', { status: 'completed', conclusion: 'failure' }, 'CI ✗'],
  ])('the Issues pane shows %s', (_name, suite, words) => {
    ci(suite);
    show({ onlyNews: true });
    expect(screen.getByTestId('project-ci-chip')).toHaveTextContent(words);
  });

  it('the Issues pane shows a project that is not signed in, and the time of a kept list', () => {
    show({ onlyNews: true }, 'none');
    expect(screen.getByTestId('project-identity-chip')).toHaveTextContent('eltmon · not signed in');
    cleanup();
    show({ onlyNews: true, scan: 'failed', keptAt: new Date(new Date().setHours(14, 5, 0, 0)).toISOString() });
    expect(screen.getByTestId('issues-kept')).toHaveTextContent('as of 14:05');
    expect(screen.getByTestId('issues-kept')).toHaveAttribute('title', 'as of 14:05, could not be checked');
  });

  it('shows the in-flight deploy of its project (PAN-3751)', () => {
    useDashboardStore.setState({ deployByProjectKey: { overdeck: {
      projectKey: 'overdeck', trigger: 'pan reload', phase: 'awaiting-approval', pid: 1, startedAt: new Date().toISOString(),
    } } });
    show({ onlyNews: true });
    expect(screen.getByTestId('project-deploy-chip')).toHaveTextContent('Deploy: approve restart');
  });

  it.each([
    ['of others', true, [], false],
    ['of others with a star', true, ['overdeck'], true],
    ['own', false, [], true],
  ])('shows a failed CI of a project %s by whether the user can repair it (PAN-8099)', async (_name, ofOthers, stars, isShown) => {
    ci({ status: 'completed', conclusion: 'failure' });
    const news = vi.fn(async (url: string) => Response.json(url === '/api/registered-projects/personal'
      ? { stars, lastUsed: {}, open: [] }
      : { asOf: 1, projects: [{ key: 'overdeck', ...(ofOthers ? { ofOthers } : {}) }] }));
    vi.stubGlobal('fetch', news);
    show({ onlyNews: true });
    await waitFor(() => expect(news).toHaveBeenCalledTimes(ofOthers ? 2 : 1));
    await waitFor(() => expect(screen.queryByTestId('project-ci-chip') !== null).toBe(isShown));
  });

  it('opens the CI run in a new window', () => {
    ci({ status: 'completed', conclusion: 'success' });
    const open = vi.fn();
    vi.stubGlobal('open', open);
    show();
    fireEvent.click(screen.getByTestId('project-ci-chip'));
    expect(open).toHaveBeenCalledWith('https://github.com/eltmon/overdeck/actions/runs/101', '_blank', 'noopener,noreferrer');
  });
});
