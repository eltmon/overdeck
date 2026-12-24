/** "Waits for", in the page of an epic (PAN-7139). */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EpicListedPullRequest, EpicReadResponse, EpicWait } from '@overdeck/contracts';
import { toast } from 'sonner';

import { epicOf, item, lastToast, loose, mergedPr, preview, prUrl, pullRequest, readyPr, renderEpicPage, stubServer, ticket, wait, type FakeServer } from './epicFixtures';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.mocked(toast).mockClear();
  vi.unstubAllGlobals();
});

const ITEMS = '/api/epics/FERRY-200/items';
/** web #12 on F-1, with these waits, and other open work. */
function epicWith(waits: (pr: EpicListedPullRequest) => EpicWait[] = () => [], over: Partial<EpicListedPullRequest> = {}): EpicReadResponse {
  const pr = pullRequest('web', 12, over);
  pr.waits = waits(pr);
  const back = pullRequest('web', 14);
  back.waits = [wait(back, preview('web', 12))];
  return epicOf([
    ticket('F-1', pr.waits.some((entry) => !entry.done) ? 'blocked' : 'in-progress', { pullRequests: [pr] }),
    ticket('F-2', 'in-progress', { pullRequests: [pullRequest('api', 13, { title: 'Seats' }), mergedPr('api', 9)] }),
    ticket('F-3', 'blocked', { pullRequests: [back] }),
  ], { attached: [loose(9, pullRequest('docs', 58, { title: 'Limits' }), 'in-progress')] });
}
const openPanel = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'web #12 waits for…' }));
  return screen.getByTestId('epic-wait-panel');
};
const radio = (panel: HTMLElement, name: RegExp) => within(panel).getByRole('radio', { name });
const created = (server: FakeServer, id = 71) => { server.onWrite = () => Response.json({ item: item(id), created: true, pullRequest: null }, { status: 201 }); };

describe('adding a wait', () => {
  it('offers the epic\'s other open pull requests, and adds the chosen one with one write', async () => {
    const server = stubServer(epicWith());
    created(server);
    renderEpicPage();
    const panel = await openPanel();
    expect(panel).toHaveTextContent('What must happen before web #12 can merge?This is your note. It doesn\'t lock the merge on GitHub.');
    expect(within(panel).getAllByRole('radio').map((input) => input.closest('label')!.textContent)).toEqual([
      'api #13 F-2 · Seats', 'web #14 F-3 · web 14 · already waits for this one', 'docs #58 Limits',
    ]);
    expect(within(panel).getByRole('button', { name: 'Add wait' })).toBeDisabled();
    fireEvent.click(radio(panel, /api #13/));
    expect(panel).not.toHaveTextContent('Overdeck sees a deploy only');
    fireEvent.click(within(panel).getByRole('button', { name: 'Deployed' }));
    expect(panel).toHaveTextContent('Overdeck sees a deploy only where release checks are set up for the repository. Everywhere else, you confirm it.');
    fireEvent.click(within(panel).getByRole('button', { name: 'Add wait' }));

    await waitFor(() => expect(screen.queryByTestId('epic-wait-panel')).toBeNull());
    expect(server.writes).toEqual([{ method: 'POST', url: ITEMS, body: { kind: 'wait', subject: prUrl('web', 12), target: prUrl('api', 13), until: 'deployed' } }]);
    const { text, undo } = lastToast(vi.mocked(toast));
    expect(text).toBe('web #12 now waits for api #13');
    act(() => undo!());
    await waitFor(() => expect(server.writes.at(-1)).toMatchObject({ method: 'DELETE', url: `${ITEMS}/71` }));
  });

  it('disables a choice that would close a loop', async () => {
    stubServer(epicWith());
    renderEpicPage();
    expect(radio(await openPanel(), /web #14/)).toBeDisabled();
  });

  it('does not offer a pull request twice, nor one that it already waits for', async () => {
    const epic = epicWith((pr) => [wait(pr, preview('Api', 13))]);
    stubServer({ ...epic, children: [...(epic.children as []), ticket('F-4', 'in-progress', { pullRequests: [pullRequest('docs', 58)] })] });
    renderEpicPage();
    expect(within(await openPanel()).getAllByRole('radio')).toHaveLength(2);
  });

  it('looks a pasted link up with one dry run and stores nothing before Add wait', async () => {
    const server = stubServer(epicWith());
    server.onWrite = () => Response.json({ item: null, created: false, pullRequest: preview('gate', 318, { title: 'Reserve seats', author: 'ines' }) });
    renderEpicPage();
    const panel = await openPanel();
    expect(within(panel).getByRole('button', { name: 'Look up' })).toBeDisabled();
    fireEvent.change(within(panel).getByLabelText('Pull request to wait for'), { target: { value: ' acme/gate#318 ' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Look up' }));
    const found = await within(panel).findByRole('radio', { name: /acme\/gate #318/ });
    expect(found).toBeChecked();
    expect(found.closest('label')).toHaveTextContent('acme/gate #318 Reserve seats · by ines · Open');
    expect(server.writes).toEqual([{ method: 'POST', url: ITEMS, body: { kind: 'wait', subject: prUrl('web', 12), target: 'acme/gate#318', until: 'merged', dryRun: true } }]);

    created(server);
    fireEvent.click(within(panel).getByRole('button', { name: 'Deployed' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Add wait' }));
    await waitFor(() => expect(screen.queryByTestId('epic-wait-panel')).toBeNull());
    expect(server.writes).toHaveLength(2);
    expect(server.writes[1]!.body).toEqual({ kind: 'wait', subject: prUrl('web', 12), target: prUrl('gate', 318), until: 'deployed' });
  });

  it('shows the server\'s loop message under the field', async () => {
    const loop = 'This closes a loop: acme/web#12 waits for acme/web#14, acme/web#14 waits for acme/web#12';
    const server = stubServer(epicWith(), { onWrite: () => Response.json({ error: loop, code: 'loop' }, { status: 409 }) });
    renderEpicPage();
    const panel = await openPanel();
    fireEvent.change(within(panel).getByLabelText('Pull request to wait for'), { target: { value: 'acme/web#14' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Look up' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent(loop);
    expect(within(panel).getByRole('button', { name: 'Add wait' })).toBeDisabled();
    expect(server.writes).toHaveLength(1);
  });
});

describe('a wait', () => {
  it.each([
    ['open', {}, 'Waits for gate #318 to be merged. Still open. By ada for QUAY-61.'],
    ['closed', { status: 'closed', statusText: 'Closed without merging' }, 'Waits for gate #318 to be merged. Closed without merging. By ada for QUAY-61.'],
    ['unknown', { status: 'unknown', statusText: 'Not read yet', ticket: null }, 'Waits for gate #318 to be merged. Not read yet. By ada.'],
    ['merged', { done: true, status: 'merged', statusText: 'Merged' }, 'Waited for gate #318 to be merged. Merged. By ada for QUAY-61.'],
    ['deployed', { until: 'deployed', done: true, status: 'deployed', statusText: 'Deployed, confirmed by you' }, 'Waited for gate #318 to be deployed. Deployed, confirmed by you. By ada for QUAY-61.'],
    ['not visible', { until: 'deployed', status: 'deploy-not-visible', statusText: 'Merged, deploy not visible' }, 'Waits for gate #318 to be deployed. Merged, not known to be deployed. Overdeck can\'t see deploys of this repository. By ada for QUAY-61.It\'s deployed'],
  ] as Array<[string, Partial<EpicWait>, string]>)('says where the other pull request stands: %s', async (_name, over, text) => {
    stubServer(epicWith((pr) => [wait(pr, preview('gate', 318), { id: 5, ticket: 'QUAY-61', ...over })]));
    renderEpicPage();
    expect(await screen.findByTestId('epic-wait-5')).toHaveTextContent(text);
  });

  it('says that the last read failed', async () => {
    stubServer(epicWith((pr) => [wait(pr, preview('gate', 318, { stale: true, author: null }), { id: 5 })]));
    renderEpicPage();
    expect((await screen.findByTestId('epic-wait-5')).textContent).toBe('Waits for gate #318 to be merged. Still open. Could not be read just now.');
  });

  it('offers It\'s deployed as a button where no deploy is visible, and takes it back with Undo', async () => {
    const server = stubServer(epicWith((pr) => [wait(pr, preview('gate', 318), { id: 5, until: 'deployed', status: 'deploy-not-visible' })]));
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: 'It\'s deployed' }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    act(() => lastToast(vi.mocked(toast)).undo!());
    await waitFor(() => expect(server.writes.map(({ url, body }) => [url, body])).toEqual([[`${ITEMS}/5/deployed`, {}], [`${ITEMS}/5/deployed`, { undo: true }]]));
  });

  it('offers only the muted link where Overdeck says that it is not deployed', async () => {
    const server = stubServer(epicWith((pr) => [wait(pr, preview('gate', 318), { id: 5, until: 'deployed', status: 'not-deployed', statusText: 'Merged, checking the deploy' })]));
    renderEpicPage();
    const line = await screen.findByTestId('epic-wait-5');
    expect(line).toHaveTextContent('Merged, checking the deploy.');
    expect(within(line).queryByRole('button', { name: 'It\'s deployed' })).toBeNull();
    fireEvent.click(within(line).getByRole('button', { name: 'It\'s deployed anyway' }));
    await waitFor(() => expect(server.writes[0]!.url).toBe(`${ITEMS}/5/deployed`));
  });

  it('is removed, and Undo adds it again with its addresses and confirms its deploy again', async () => {
    const server = stubServer(epicWith((pr) => [wait(pr, preview('gate', 318), { id: 5, until: 'deployed', done: true, status: 'deployed', statusText: 'Deployed, confirmed by you', confirmedAt: '2026-12-24T09:00:00.000Z' })]));
    created(server, 88);
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove this wait for gate #318' }));
    await waitFor(() => expect(lastToast(vi.mocked(toast)).text).toBe('Wait removed'));
    act(() => lastToast(vi.mocked(toast)).undo!());
    await waitFor(() => expect(server.writes.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['DELETE', `${ITEMS}/5`, undefined],
      ['POST', ITEMS, { kind: 'wait', subject: prUrl('web', 12), target: prUrl('gate', 318), until: 'deployed' }],
      ['POST', `${ITEMS}/88/deployed`, {}],
    ]));
  });

  it('leaves Merge on a blocked ticket', async () => {
    const pr = readyPr('web', 12);
    pr.waits = [wait(pr, preview('gate', 318))];
    stubServer(epicOf([ticket('F-1', 'blocked', { pullRequests: [pr] })]));
    renderEpicPage();
    const row = await screen.findByTestId('epic-row-F-1');
    expect(within(row).getByText('Blocked')).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'Merge web #12 on GitHub' })).toHaveAttribute('href', prUrl('web', 12));
  });
});
