/** Attaching loose work to an epic, in two steps, and detaching it (PAN-7139). */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';

import type { Conversation } from '../../CommandDeck/conversation-types';
import { conversation, epicOf, item, lastToast, preview, prUrl, renderEpicPage, stubServer, ticket } from './epicFixtures';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

afterEach(() => {
  cleanup();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const ITEMS = '/api/epics/FERRY-200/items';

describe('attaching a pull request', () => {
  const openPanel = async (text: string) => {
    fireEvent.click(await screen.findByRole('button', { name: 'Attach pull request…' }));
    const panel = screen.getByTestId('epic-attach');
    fireEvent.change(within(panel).getByLabelText('Pull request to attach'), { target: { value: text } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Look up' }));
    return panel;
  };

  it('shows it first, stores it only after Attach, and offers Undo', async () => {
    const server = stubServer(epicOf([]), { onWrite: () => Response.json({ item: null, created: false, pullRequest: preview('fares', 47, { title: 'Round down', isDraft: true }) }) });
    renderEpicPage();
    const panel = await openPanel(' acme/fares#47 ');
    expect(await within(panel).findByTestId('epic-attach-preview')).toHaveTextContent('acme/fares #47 Round downby ada · DraftAttach fares #47 to FERRY-200?');
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }));
    expect(within(panel).queryByTestId('epic-attach-preview')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Look up' }));
    const attach = await within(panel).findByRole('button', { name: 'Attach' });
    expect(server.writes.map((write) => write.body)).toEqual(Array(2).fill({ kind: 'pull-request', subject: 'acme/fares#47', dryRun: true }));

    server.onWrite = () => Response.json({ item: item(80), created: true, pullRequest: null }, { status: 201 });
    fireEvent.click(attach);
    await waitFor(() => expect(screen.queryByTestId('epic-attach')).toBeNull());
    expect(server.writes.at(-1)!.body).toEqual({ kind: 'pull-request', subject: prUrl('fares', 47) });
    const { text, undo } = lastToast(vi.mocked(toast));
    expect(text).toBe('Attached');
    act(() => undo!());
    await waitFor(() => expect(server.writes.at(-1)).toMatchObject({ method: 'DELETE', url: `${ITEMS}/80` }));
  });

  it('says that it is attached already, and why it cannot be read', async () => {
    const server = stubServer(epicOf([]), { onWrite: () => Response.json({ item: item(80), created: false, pullRequest: preview('fares', 47) }) });
    renderEpicPage();
    const panel = await openPanel('acme/fares#47');
    expect(await within(panel).findByText('Already attached.')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Attach' })).toBeNull();
    server.onWrite = () => Response.json({ error: 'acme/fares#47 does not exist, or Overdeck cannot read it', code: 'unreadable' }, { status: 404 });
    fireEvent.click(within(panel).getByRole('button', { name: 'Look up' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('acme/fares#47 does not exist, or Overdeck cannot read it');
  });
});

describe('the conversations of an epic', () => {
  const rows: Conversation[] = [
    conversation('logs', { title: 'Get the logs', issueId: 'FERRY-200', createdAt: '2026-12-22T10:00:00Z' }),
    conversation('agent-ferry-200', { title: 'An agent', issueId: 'FERRY-200', createdAt: '2026-12-21T10:00:00Z' }),
    conversation('form', { title: 'Build the form', issueId: 'F-1', isWorking: true, createdAt: '2026-12-20T10:00:00Z' }),
    conversation('@attic/1', { title: 'Price rules', issueId: 'F-1', origin: 'linked', machineLabel: 'attic.local', sessionAlive: false }),
    conversation('free', { title: 'Compare limits' }),
    conversation('elsewhere', { title: 'Another ticket', issueId: 'Z-9' }),
  ];
  const epic = epicOf([ticket('F-1', 'in-progress')]);
  /** The server keeps the links that are written to it. */
  function serverWithLinks() {
    const server = stubServer(epic, { conversations: rows });
    server.onWrite = ({ url, body }) => {
      const name = decodeURIComponent(url.split('/')[3]!);
      const { issueId } = body as { issueId: string | null };
      server.conversations = server.conversations.map((row) => (row.name === name ? { ...row, issueId } : row));
      return Response.json({ issueId });
    };
    return server;
  }

  it('says for each why it is here, and offers Detach only for what the operator attached', async () => {
    stubServer(epic, { conversations: rows });
    renderEpicPage();
    const list = await screen.findByTestId('epic-conversations');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(4));
    expect(screen.getByTestId('epic-conversation-logs')).toHaveTextContent('Attached by you · no ticket');
    expect(screen.getByTestId('epic-conversation-agent-ferry-200')).toHaveTextContent('Works on FERRY-200');
    expect(screen.getByTestId('epic-conversation-form')).toHaveTextContent(/Working · Claude Code · .*Comes with F-1$/);
    expect(within(list).getAllByRole('button', { name: /^Detach/ }).map((button) => button.getAttribute('aria-label'))).toEqual(['Detach Get the logs']);
    expect(screen.getByLabelText('Epic')).toHaveTextContent('Attached by you1 conversation, 0 pull requests');
  });

  it('opens a linked machine\'s conversation in the read-only drawer, and writes nothing to it', async () => {
    const server = stubServer(epic, { conversations: rows });
    renderEpicPage();
    const row = await screen.findByTestId('epic-conversation-@attic/1');
    expect(row).toHaveAttribute('data-read-only', 'true');
    expect(row).toHaveTextContent('Comes with F-1 · on attic, read only here');
    expect(within(row).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(row).getByRole('button'));
    expect(screen.getByTestId('ticket-conversation-peek')).toHaveTextContent('This conversation runs on attic, a linked machine.');
    expect(window.location.pathname).toBe('/');
    expect(server.writes).toEqual([]);
  });

  it('detaches one and links it again with Undo', async () => {
    const server = serverWithLinks();
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Detach Get the logs' }));
    await waitFor(() => expect(screen.queryByTestId('epic-conversation-logs')).toBeNull());
    const { text, undo } = lastToast(vi.mocked(toast));
    expect(text).toBe('Detached. The conversation itself is unchanged.');
    act(() => undo!());
    await screen.findByTestId('epic-conversation-logs');
    expect(server.writes).toEqual([null, 'FERRY-200'].map((issueId) => ({ method: 'PATCH', url: '/api/conversations/logs/issue', body: { issueId } })));
  });

  it('offers only conversations without a ticket, and attaches one after the second click', async () => {
    const server = serverWithLinks();
    renderEpicPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Attach a conversation' }));
    const panel = screen.getByTestId('link-conversation-panel');
    expect((await within(panel).findAllByTestId(/^link-candidate-/)).map((row) => row.dataset.testid)).toEqual(['link-candidate-free']);
    fireEvent.click(within(panel).getByRole('button', { name: 'Attach…' }));
    expect(server.writes).toEqual([]);
    fireEvent.click(within(panel).getByRole('button', { name: 'Attach' }));
    expect(await screen.findByTestId('epic-conversation-free')).toHaveTextContent('Attached by you · no ticket');
    act(() => lastToast(vi.mocked(toast)).undo!());
    await waitFor(() => expect(screen.queryByTestId('epic-conversation-free')).toBeNull());
    expect(server.writes.map((write) => write.body)).toEqual([{ issueId: 'FERRY-200' }, { issueId: null }]);
  });
});
