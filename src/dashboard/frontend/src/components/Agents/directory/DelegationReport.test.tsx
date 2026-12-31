/** PAN-8205: a task at an external A2A agent in the detail pane. */
import type { DirectoryDelegation, DirectoryEntry } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { delegationLine } from './delegation-text';
import { DirectoryDetail } from './DirectoryDetail';

const AGENT = 'agents.example.com/research';
const NOW = new Date('2026-12-31T10:05:00.000Z');
const entry = (delegation: Partial<DirectoryDelegation> = {}): DirectoryEntry => ({
  id: 'agent-pan-1-worker-1', kind: 'external', label: AGENT, location: 'local', projectKey: 'overdeck', issueId: 'PAN-1', issueTitle: null,
  parentId: 'agent-pan-1', role: null, harness: 'unknown', model: 'unknown', state: 'done', startedAt: '2026-12-31T10:00:00.000Z',
  lastActivityAt: '2026-12-31T10:03:12.000Z', costUsd: null, source: 'a2a', transcript: null,
  delegation: { agent: AGENT, outcome: 'completed', endedAt: '2026-12-31T10:03:12.000Z', unreachableSince: null, ...delegation },
});

function show(selected: DirectoryEntry, answer: () => Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL) => answer());
  vi.stubGlobal('fetch', fetchMock);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DirectoryDetail entry={selected} entriesById={new Map([[selected.id, selected]])} onSelectEntry={() => {}} />
    </QueryClientProvider>,
  );
  return () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/workers/'));
}
const pane = () => within(document.querySelector<HTMLElement>('[data-component="delegation-report"]')!);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the line with outcome and elapsed time', () => {
  it.each<[Partial<DirectoryDelegation>, string]>([
    [{}, 'Done after 3m 12s'],
    [{ outcome: 'needs-input', endedAt: '2026-12-31T10:00:21.000Z' }, 'Needs an answer after 21s'],
    [{ outcome: 'needs-sign-in' }, 'Needs your sign-in after 3m 12s'],
    [{ outcome: 'not-delivered' }, 'Not sent'],
    [{ outcome: 'unknown-delivery' }, 'Not known whether it arrived, after 3m 12s'],
    [{ outcome: null, endedAt: null }, `Waiting for ${AGENT}, 5m 0s`],
    [{ outcome: null, endedAt: null, unreachableSince: '2026-12-31T10:04:35.000Z' }, `No connection to ${AGENT} for 25s. Overdeck keeps asking.`],
  ])('%o', (delegation, line) => {
    expect(delegationLine(entry(delegation), NOW)).toBe(line);
  });

  it('announces the state only, not each step of the running time', () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
    const line = () => document.querySelector('[data-component="delegation-line"]')!.textContent;
    show(entry({ outcome: null, endedAt: null }), () => Response.json({}));
    const announced = screen.getByRole('status');
    const before = line();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(line()).not.toBe(before);
    expect(screen.getByRole('status')).toBe(announced);
    expect(announced.textContent).toBe(`Waiting for ${AGENT}`);
  });
});

describe('the report', () => {
  it('is plain text with its files as downloads, and an unknown cost', async () => {
    const body = '**bold** <img src=x onerror=alert(1)> [link](https://evil.example)';
    show(entry(), () => Response.json({ reports: [{ seq: 1, body, files: [{ name: 'my chart.png', mediaType: 'image/png', bytes: 2048 }] }], lastAssistantMessage: null }));
    expect(await screen.findByText(body)).toBeInTheDocument();
    expect(pane().queryByRole('img')).toBeNull();
    const links = pane().getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/api/workers/agent-pan-1-worker-1/files/my%20chart.png']);
    expect(links[0]).toHaveAttribute('download', 'my chart.png');
    expect(document.querySelector('[data-component="delegation-line"]')).toHaveTextContent('Done after 3m 12s');
    expect(screen.getByText('· cost unknown')).toBeInTheDocument();
    expect(screen.getByText('Spawned by agent-pan-1')).toBeInTheDocument();
    expect(screen.queryByText(/Launched outside Overdeck/)).toBeNull();
  });

  it('is not asked for while the agent works', () => {
    const asked = show(entry({ outcome: null, endedAt: null }), () => Response.json({}));
    expect(pane().getByText(/^No reply yet/)).toBeInTheDocument();
    expect(asked()).toEqual([]);
  });

  it('of a stopped run is what Overdeck knows about the stop', async () => {
    show(entry({ outcome: 'stopped' }), () => Response.json({ reports: [], lastAssistantMessage: 'Stopped. It confirmed that the task is canceled.' }));
    expect(await screen.findByText(/It confirmed that the task is canceled/)).toBeInTheDocument();
  });

  it('that could not be loaded can be asked for again', async () => {
    let fails = true;
    show(entry(), () => (fails ? new Response('', { status: 500 }) : Response.json({ reports: [{ seq: 1, body: 'here' }], lastAssistantMessage: null })));
    expect(await screen.findByRole('alert')).toHaveTextContent('The report could not be loaded.');
    fails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('here')).toBeInTheDocument();
  });
});
