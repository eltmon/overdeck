/** PAN-8036: the merge rule of an issue in Overview. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../lib/store';
import { installStrictFetchMock } from '../../test-utils/strictFetchMock';
import { WhenItMerges } from './WhenItMerges';

const UNKNOWN = /Overdeck does not know yet which one applies\./;

function show(derived: object | null, rule?: boolean) {
  let current = rule;
  const written: unknown[] = [];
  const server = installStrictFetchMock(({ method, url, init }) => {
    if (url.endsWith('/api/dashboard/session')) return Response.json({ csrfToken: 'test' });
    if (method === 'GET' && url === '/api/merge-train/auto-merge') {
      return Response.json({ issues: current === undefined ? [] : [{ issueId: 'PAN-1', autoMerge: current }] });
    }
    if (method === 'POST' && url === '/api/merge-train/policy/PAN-1') {
      const body = JSON.parse(String(init?.body)) as { policy: 'auto' | 'hold' };
      written.push(body);
      current = body.policy === 'auto';
      return Response.json({ effectivePolicy: body.policy });
    }
    return undefined;
  });
  useDashboardStore.setState({
    derivedIssueStateByIssueId: derived ? { 'PAN-1': { issueId: 'PAN-1', attention: [], ...derived } } : {},
  } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <WhenItMerges issueId="PAN-1" headingClass="" />
    </QueryClientProvider>,
  );
  return { server, written };
}
const pressed = () => ['Auto', 'Hold'].filter((name) => screen.getByRole('button', { name: new RegExp(name) }).getAttribute('aria-pressed') === 'true');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDashboardStore.setState({ derivedIssueStateByIssueId: {} } as Parameters<typeof useDashboardStore.setState>[0]);
});

describe('WhenItMerges', () => {
  it('shows the rule in force, and a press on the other one writes it once', async () => {
    const { server, written } = show({ state: 'in-review' }, true);
    expect(screen.getByRole('heading', { name: 'When it merges' })).toBeInTheDocument();
    await waitFor(() => expect(pressed()).toEqual(['Auto']));
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Hold/ }));
    await waitFor(() => expect(written).toEqual([{ policy: 'hold' }]));
    await waitFor(() => expect(pressed()).toEqual(['Hold']));
    await server.assertNoUnexpectedRequests();
  });

  it('says that no rule is known before there is a pull request, and still writes one', async () => {
    const { written } = show({ state: 'working' });
    expect(screen.getByText(UNKNOWN)).toBeInTheDocument();
    expect(pressed()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /Auto/ }));
    await waitFor(() => expect(written).toEqual([{ policy: 'auto' }]));
    await waitFor(() => expect(pressed()).toEqual(['Auto']));
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  it.each([
    ['is merged', { state: 'merged' }],
    ['is closed', { state: 'closed' }],
    ['stays on this computer', { state: 'in-review', staysLocal: true }],
    ['is not known', null],
  ])('is absent for an issue that %s', (_name, derived) => {
    show(derived, true);
    expect(screen.queryByTestId('drawer-details-when-it-merges')).toBeNull();
  });
});
