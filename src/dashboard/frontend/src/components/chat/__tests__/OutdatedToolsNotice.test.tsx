/** PAN-8349: the line for a session that needs a restart to get new Overdeck tools, and its Restart button. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { OutdatedToolsNotice } from '../OutdatedToolsNotice';

function conversation(outdatedTools: Conversation['outdatedTools'], over: Partial<Conversation> = {}): Conversation {
  return {
    id: 1, name: 'codex a', tmuxSession: 'conv-codex-a', status: 'active', cwd: '/p', issueId: null,
    createdAt: '2026-12-31T20:00:00.000Z', endedAt: null, lastAttachedAt: null, sessionAlive: true, title: 'Codex',
    outdatedTools, ...over,
  };
}
const ONE = { added: ['wait_job'], changed: [] };

let client: QueryClient;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  client = new QueryClient();
  fetchMock = vi.fn<typeof fetch>(async () => Response.json({ restarted: 'codex a' }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const tree = (conv: Conversation) => <QueryClientProvider client={client}><OutdatedToolsNotice conversation={conv} /></QueryClientProvider>;
const notice = () => screen.queryByTestId('outdated-tools-notice');
const button = () => screen.getByRole<HTMLButtonElement>('button');

describe('OutdatedToolsNotice (PAN-8349)', () => {
  it.each([
    [['wait_job'], [], 'the new tool wait_job'],
    [[], ['done'], 'the changed tool done'],
    [['a', 'b', 'c'], [], '3 new tools'],
    [[], ['a', 'b'], '2 changed tools'],
    [['a', 'b'], ['c'], '3 new or changed tools'],
  ])('says what a restart brings: %j %j', (added, changed, what) => {
    render(tree(conversation({ added, changed })));
    const line = screen.getByText(`After an Overdeck update, this conversation needs a restart to get ${what}.`);
    expect(line.title).toBe([...added, ...changed].join(', '));
    expect(button()).toHaveTextContent('Restart');
  });

  it.each<[string, Conversation]>([
    ['a current tool list', conversation(null)],
    ['an older dashboard', conversation(undefined)],
    ['a conversation on a linked machine', conversation(ONE, { origin: 'linked', machineState: 'online' })],
  ])('renders nothing for %s', (_what, conv) => {
    render(tree(conv));
    expect(notice()).toBeNull();
  });

  it('waits for the end of the turn, and restarts nothing by itself', () => {
    const view = render(tree(conversation(ONE, { isWorking: true })));
    expect(button().disabled).toBe(true);
    expect(button().parentElement?.title).toBe('You can restart when the current turn ends.');
    fireEvent.click(button());
    view.rerender(tree(conversation(ONE, { isWorking: false })));
    expect(button().disabled).toBe(false);
    expect(button().parentElement?.title).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends one request, shows Restarting…, then hides until another update', async () => {
    let answer = (_response: Response) => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const view = render(tree(conversation(ONE)));
    fireEvent.click(button());
    await waitFor(() => expect(button()).toHaveTextContent('Restarting…'));
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    expect(fetchMock.mock.calls).toEqual([['/api/conversations/codex%20a/restart', { method: 'POST' }]]);

    answer(Response.json({ restarted: 'codex a' }));
    await waitFor(() => expect(notice()).toBeNull());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    view.rerender(tree(conversation({ added: ['newer'], changed: [] })));
    expect(notice()).not.toBeNull();
  });

  it('keeps the line and shows the error of a refusal', async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ error: 'The conversation is working. Restart it when the turn ends.', code: 'working' }, { status: 409 }));
    render(tree(conversation(ONE)));
    fireEvent.click(button());
    await waitFor(() => expect(notice()).toHaveTextContent('The conversation is working. Restart it when the turn ends.'));
    expect(button().disabled).toBe(false);
  });
});
