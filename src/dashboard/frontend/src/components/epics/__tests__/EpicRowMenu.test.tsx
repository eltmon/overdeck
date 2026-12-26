/** What the operator says about a row: marks, taking a confirmed pull request back, and Detach (PAN-7139). */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EpicReadResponse } from '@overdeck/contracts';
import { toast } from 'sonner';

import { epicOf, item, lastToast, loose, prUrl, pullRequest, renderEpicPage, stubServer, ticket } from './epicFixtures';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.unstubAllGlobals();
});

const ITEMS = '/api/epics/FERRY-200/items';
/** The first write brings `after`, the second `before` again. */
function between(before: EpicReadResponse, after: EpicReadResponse, id = 71) {
  const server = stubServer(before);
  server.onWrite = ({ method, url }) => {
    server.epic = server.epic === before ? after : before;
    if (method === 'DELETE') return Response.json({ removed: item(id) });
    return Response.json(url.endsWith('/answers') ? { items: [item(id)] } : { item: item(id), created: true, pullRequest: null });
  };
  return server;
}
const openMenu = async (id: string) => {
  fireEvent.click(await screen.findByRole('button', { name: `More for ${id}` }));
  return screen.getByRole('menu');
};
const pick = async (id: string, label: string) => { fireEvent.click(within(await openMenu(id)).getByRole('menuitem', { name: label })); };
const labels = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((entry) => entry.textContent);
const undo = () => act(() => lastToast(vi.mocked(toast)).undo!());

describe('EpicRowMenu', () => {
  it('marks a ticket optional and needed again', async () => {
    const server = between(epicOf([ticket('F-1', 'not-started')]), epicOf([ticket('F-1', 'not-started', { optional: { id: 71 } })]));
    renderEpicPage();
    await pick('F-1', 'Mark as optional');
    expect(await screen.findByText('Optional')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
    await pick('F-1', 'Mark as needed');
    await waitFor(() => expect(screen.queryByText('Optional')).toBeNull());
    expect(server.writes.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', ITEMS, { kind: 'optional', subject: 'F-1' }], ['DELETE', `${ITEMS}/71`, undefined],
    ]);
  });

  it('marks a ticket replaced by another one that is not replaced itself, and takes it back', async () => {
    const others = [ticket('F-2', 'not-started'), ticket('F-3', 'finished', { replaced: { id: 5, by: 'F-2' } })];
    const server = between(
      epicOf([ticket('F-1', 'not-started'), ...others]),
      epicOf([ticket('F-1', 'finished', { stateText: 'Replaced by F-2', replaced: { id: 71, by: 'F-2' } }), ...others]),
    );
    renderEpicPage();
    await pick('F-1', 'Replaced by another ticket…');
    const panel = screen.getByTestId('epic-replace-panel');
    expect(panel).toHaveTextContent('Which ticket replaces F-1?F-1 then stops counting as needed work. Its status in Jira stays as it is.');
    expect(within(panel).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['F-2Title of F-2']);
    fireEvent.click(within(panel).getByRole('button', { name: /^F-2/ }));

    fireEvent.click(await screen.findByText('F-1 (replaced), F-3 (replaced)'));
    expect(labels(await openMenu('F-1'))).toEqual(['Mark as optional', 'Not replaced after all']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Not replaced after all' }));
    await waitFor(() => expect(screen.getByTestId('epic-group-todo')).toHaveTextContent('F-1'));
    undo();
    await waitFor(() => expect(server.writes.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', ITEMS, { kind: 'replaced', subject: 'F-1', target: 'F-2' }], ['DELETE', `${ITEMS}/71`, undefined],
      ['POST', ITEMS, { kind: 'replaced', subject: 'F-1', target: 'F-2' }],
    ]));
  });

  it('shows a loop that the server refuses, in the panel', async () => {
    stubServer(epicOf([ticket('F-1', 'not-started'), ticket('F-2', 'not-started')]), {
      onWrite: () => Response.json({ error: 'This closes a loop: F-1 is replaced by F-2, F-2 is replaced by F-1', code: 'loop' }, { status: 409 }),
    });
    renderEpicPage();
    await pick('F-1', 'Replaced by another ticket…');
    fireEvent.click(within(screen.getByTestId('epic-replace-panel')).getByRole('button', { name: /^F-2/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This closes a loop: F-1 is replaced by F-2, F-2 is replaced by F-1');
  });

  it('takes a confirmed pull request back, and Undo confirms it again', async () => {
    const own = pullRequest('web', 1);
    const confirmed = pullRequest('web', 12, { itemId: 70 });
    const server = between(epicOf([ticket('F-1', 'in-progress', { pullRequests: [own, confirmed] })]), epicOf([ticket('F-1', 'in-progress', { pullRequests: [own] })]));
    renderEpicPage();
    expect(labels(await openMenu('F-1'))).toEqual(['Mark as optional', 'web #12 is not this ticket', 'Replaced by another ticket…']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'web #12 is not this ticket' }));
    await waitFor(() => expect(screen.queryByTestId('epic-pr-web #12')).toBeNull());
    undo();
    await screen.findByTestId('epic-pr-web #12');
    const pair = { ticket: 'F-1', pr: prUrl('web', 12) };
    expect(server.writes.map((write) => write.body)).toEqual([{ confirm: [], notThisTicket: [pair] }, { confirm: [pair], notThisTicket: [] }]);
  });

  it('detaches a loose pull request, and Undo attaches its address again', async () => {
    const server = between(epicOf([], { attached: [loose(9, pullRequest('docs', 58), 'in-progress')] }), epicOf([]));
    renderEpicPage();
    expect(labels(await openMenu('docs #58'))).toEqual(['Detach']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Detach' }));
    await waitFor(() => expect(screen.queryByTestId('epic-row-docs #58')).toBeNull());
    expect(lastToast(vi.mocked(toast)).text).toBe('Detached. The pull request itself is unchanged.');
    undo();
    await screen.findByTestId('epic-row-docs #58');
    expect(server.writes.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['DELETE', `${ITEMS}/9`, undefined], ['POST', ITEMS, { kind: 'pull-request', subject: prUrl('docs', 58) }],
    ]);
  });
});
