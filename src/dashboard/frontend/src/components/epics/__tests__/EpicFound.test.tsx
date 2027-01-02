/** Confirm, refuse and bring back the pull requests that Overdeck found (PAN-7139). */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EpicFoundPullRequest, EpicReadResponse } from '@overdeck/contracts';
import { toast } from 'sonner';

import { epicOf, found, item, lastToast, mention, preview, prUrl, pullRequest, renderEpicPage, stubServer, ticket, type FakeServer } from './epicFixtures';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => {
  cleanup();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const poll = () => act(() => vi.advanceTimersByTimeAsync(30_500));
const finds = (count: number, from = 1): EpicFoundPullRequest[] => Array.from({ length: count }, (_, index) => found('web', from + index));
/** Two tickets; the second has one find, the first the rest. */
const withFinds = (list: EpicFoundPullRequest[]): EpicReadResponse =>
  epicOf([ticket('F-1', 'not-started', { found: list.slice(1) }), ticket('F-2', 'not-started', { found: list.slice(0, 1) })]);
const pair = (key: string, number: number) => ({ ticket: key, pr: prUrl('web', number) });
const openList = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /found, not confirmed$/ }));
  return screen.getByTestId('epic-found-list');
};
const send = (list: HTMLElement) => within(list).getAllByRole('button').at(-1)!;

/** Answers with one item per pair, and from then on with `next` as the epic. */
function takeAnswers(server: FakeServer, next: EpicReadResponse) {
  let id = 70;
  server.onWrite = ({ method, body }) => {
    server.epic = next;
    if (method === 'DELETE') return Response.json({ removed: item(1) });
    const { confirm, notThisTicket } = body as { confirm: unknown[]; notThisTicket: unknown[] };
    return Response.json({ items: [...confirm, ...notThisTicket].map(() => item(++id)) });
  };
}

describe('a found pull request', () => {
  it('changes no group, count or Open next, also when its title says that it is approved', async () => {
    stubServer(epicOf([ticket('F-1', 'not-started', { found: [found('web', 128, { title: 'Approved, ready to merge' })] })]));
    renderEpicPage();
    const line = await screen.findByTestId('epic-found-F-1-web #128');
    expect(line).toHaveTextContent('web #128OpenFound, not confirmed');
    expect(screen.getByTestId('epic-group-todo')).toContainElement(line);
    expect(screen.getAllByTestId(/^epic-group-/)).toHaveLength(1);
    expect(screen.getByTestId('epic-next')).toHaveAttribute('data-kind', 'found');
    expect(document.querySelectorAll('.bg-primary')).toHaveLength(0);
    expect(screen.getByTestId('epic-counts')).toHaveTextContent('1 ticket · 0 repositories');
    expect(screen.getByTestId('epic-row-F-1')).not.toHaveTextContent('No pull request yet');
  });

  it('counts after Confirm, is not asked about again, and Undo asks again', async () => {
    const before = epicOf([ticket('F-1', 'not-started', { found: [found('web', 128)] })]);
    const after = epicOf([ticket('F-1', 'in-progress', { pullRequests: [pullRequest('web', 128, { itemId: 71 })] })]);
    const server = stubServer(before);
    takeAnswers(server, after);
    renderEpicPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm web #128 for F-1' }));
    await screen.findByTestId('epic-group-progress');
    expect(server.writes).toEqual([{ method: 'POST', url: '/api/epics/FERRY-200/answers', body: { confirm: [pair('F-1', 128)], notThisTicket: [] } }]);
    expect(screen.queryByRole('button', { name: /found, not confirmed/ })).toBeNull();
    expect(screen.queryByText('Found, not confirmed')).toBeNull();

    const { text, undo } = lastToast(vi.mocked(toast));
    expect(text).toBe('web #128 now counts for F-1');
    takeAnswers(server, before);
    act(() => undo!());
    await screen.findByTestId('epic-found-F-1-web #128');
    expect(server.writes.at(-1)).toMatchObject({ method: 'DELETE', url: '/api/epics/FERRY-200/items/71' });
  });

  it('is left out after Not this ticket, and comes back with Bring back', async () => {
    const before = epicOf([ticket('F-1', 'not-started', { found: [found('web', 128)] })]);
    const server = stubServer(before);
    takeAnswers(server, epicOf([ticket('F-1', 'not-started', { leftOut: [{ ...preview('web', 128), itemId: 71 }] })]));
    renderEpicPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Not this ticket: web #128 is not for F-1' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Maybe related/ }));
    expect(server.writes[0]!.body).toEqual({ confirm: [], notThisTicket: [pair('F-1', 128)] });
    expect(lastToast(vi.mocked(toast)).text).toBe('web #128 is not for F-1. The pull request itself is unchanged.');
    expect(screen.getByTestId('epic-related')).toHaveTextContent('Maybe related 1 · Not countedweb #128 Not F-1, says youBring back');

    takeAnswers(server, before);
    fireEvent.click(screen.getByRole('button', { name: 'Bring back web #128 for F-1' }));
    await screen.findByTestId('epic-found-F-1-web #128');
    expect(server.writes[1]).toMatchObject({ method: 'DELETE', url: '/api/epics/FERRY-200/items/71' });
    expect(screen.queryByTestId('epic-related')).toBeNull();
  });

  it('shows why one answer was refused', async () => {
    stubServer(epicOf([ticket('F-1', 'not-started', { found: [found('web', 1)] })]), { onWrite: () => Response.json({ error: 'Not found any more', code: 'not-found' }, { status: 409 }) });
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm web #1 for F-1' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not found any more'));
    expect(screen.getByRole('button', { name: 'Confirm web #1 for F-1' })).toBeEnabled();
  });
});

describe('the list of found pull requests', () => {
  it('sends exactly the listed pairs in one request, with the unticked ones left out', async () => {
    const server = stubServer(withFinds(finds(8)));
    takeAnswers(server, epicOf([ticket('F-1', 'in-progress')]));
    renderEpicPage();
    const list = await openList();
    const boxes = within(list).getAllByRole('checkbox');
    expect(boxes).toHaveLength(8);
    expect(send(list)).toHaveTextContent('Confirm all 8');
    expect(list).toHaveTextContent('You are asked once for each.');
    fireEvent.click(boxes[0]!);
    expect(list).toHaveTextContent('1 left out: marked "Not this ticket". You can bring it back under Maybe related.');
    fireEvent.click(boxes[7]!);
    expect(send(list)).toHaveTextContent('Confirm 6, leave out 2');
    fireEvent.click(send(list));

    await waitFor(() => expect(screen.queryByTestId('epic-found-list')).toBeNull());
    expect(server.writes).toHaveLength(1);
    expect(server.writes[0]!.body).toEqual({
      confirm: [3, 4, 5, 6, 7, 8].map((number) => pair('F-1', number)), notThisTicket: [pair('F-1', 2), pair('F-2', 1)],
    });

    const { text, undo } = lastToast(vi.mocked(toast));
    expect(text).toBe('6 confirmed, 2 left out');
    act(() => undo!());
    await waitFor(() => expect(server.writes.slice(1).map((write) => write.url)).toEqual(
      [71, 72, 73, 74, 75, 76, 77, 78].map((id) => `/api/epics/FERRY-200/items/${id}`)));
  });

  it('says in its button what it does for one, and for none ticked', async () => {
    const server = stubServer(withFinds(finds(8)));
    const first = renderEpicPage();
    const list = await openList();
    for (const box of within(list).getAllByRole('checkbox')) fireEvent.click(box);
    expect(send(list)).toHaveTextContent('Leave out 8');
    first.unmount();
    server.epic = withFinds(finds(1));
    renderEpicPage();
    expect(send(await openList())).toHaveTextContent('Confirm 1');
  });

  it('shows the whole repository path, the author when known, and what matched', async () => {
    stubServer(epicOf([ticket('F-1', 'not-started', { found: [
      found('web', 1, { title: 'Try a link token', headRef: 'spike/F-1-token' }), found('api', 2, { title: 'F-1 link', author: null, matchedBy: ['title'], state: 'merged' }),
    ] })]));
    renderEpicPage();
    expect(within(await openList()).getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'acme/web #1 Try a link tokenFor F-1 · Open · by ada · matched branch spike/F-1-token', 'acme/api #2 F-1 linkFor F-1 · Merged · matched title',
    ]);
  });

  it('takes a later find only when the operator adds it, and drops one that was answered elsewhere', async () => {
    const server = stubServer(withFinds(finds(3)));
    renderEpicPage();
    const list = await openList();
    server.epic = withFinds([...finds(2), found('web', 9)]);
    await poll();
    expect(within(list).getAllByRole('checkbox')).toHaveLength(2);
    expect(list).toHaveTextContent('1 more found');
    fireEvent.click(send(list));
    await waitFor(() => expect(server.writes).toHaveLength(1));
    expect(server.writes[0]!.body).toEqual({ confirm: [pair('F-1', 2), pair('F-2', 1)], notThisTicket: [] });

    await waitFor(() => expect(screen.queryByTestId('epic-found-list')).toBeNull());
    const again = await openList();
    server.epic = withFinds([...finds(2), found('web', 9), found('web', 10)]);
    await poll();
    fireEvent.click(within(again).getByRole('button', { name: 'Add to the list' }));
    expect(within(again).getAllByRole('checkbox')).toHaveLength(4);
    expect(send(again)).toHaveTextContent('Confirm all 4');
  });

  it('keeps the ticks and shows the text when the server refuses', async () => {
    const server = stubServer(withFinds(finds(3)), { onWrite: () => Response.json({ error: 'The search did not find acme/web#1 for F-2', code: 'not-found' }, { status: 409 }) });
    renderEpicPage();
    const list = await openList();
    fireEvent.click(within(list).getAllByRole('checkbox')[1]!);
    fireEvent.click(send(list));
    expect(await within(list).findByRole('alert')).toHaveTextContent('The search did not find acme/web#1 for F-2');
    expect(server.writes).toHaveLength(1);
    expect(within(list).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([true, false, true]);
    expect(send(list)).toHaveTextContent('Confirm 2, leave out 1');
    expect(toast).not.toHaveBeenCalled();
  });

  it('lists at most 500 pairs', async () => {
    stubServer(withFinds(finds(503)));
    renderEpicPage();
    const list = await openList();
    expect(within(list).getAllByRole('checkbox')).toHaveLength(500);
    expect(list).toHaveTextContent('3 more found · answer these first');
    expect(send(list)).toHaveTextContent('Confirm all 500');
  });
});

describe('a mention', () => {
  it('is attached only by the second click', async () => {
    const server = stubServer(epicOf([ticket('F-1', 'not-started', { mentions: [mention('fares', 44, { title: 'Tidy the tables' })] })]));
    takeAnswers(server, epicOf([ticket('F-1', 'merged-not-finished')]));
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: /^Maybe related/ }));
    expect(screen.getByTestId('epic-related')).toHaveTextContent('fares #44 Tidy the tables · only mentions F-1');
    fireEvent.click(screen.getByRole('button', { name: 'Attach fares #44 to F-1' }));
    expect(screen.getByText('Attach to F-1?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Attach fares #44 to F-1' }));
    expect(server.writes).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    await screen.findByTestId('epic-group-merged');
    expect(server.writes[0]!.body).toEqual({ confirm: [{ ticket: 'F-1', pr: prUrl('fares', 44) }], notThisTicket: [] });
  });
});
