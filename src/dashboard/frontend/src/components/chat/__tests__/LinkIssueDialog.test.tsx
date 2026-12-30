import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import {
  canLinkConversationToIssue,
  LinkIssueDialogHost,
  LinkIssueMenuItem,
  openLinkIssueDialog,
  useLinkIssueDialogStore,
} from '../LinkIssueDialog';

// PAN-6985 WI-5: the Link to ticket dialog links or unlinks an existing
// conversation to a ticket, shows the effects sentence, and surfaces the
// server's refusal text.

const fetchMock = vi.fn();

function renderHost() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><LinkIssueDialogHost /></QueryClientProvider>);
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ name: 'conv-a', issueId: 'PAN-7' }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  act(() => useLinkIssueDialogStore.getState().close());
  vi.unstubAllGlobals();
});

describe('canLinkConversationToIssue (ac1)', () => {
  it('is false for every excluded row shape', () => {
    expect(canLinkConversationToIssue({ name: 'conv-a', origin: 'linked' })).toBe(false);
    expect(canLinkConversationToIssue({ name: 'conv-a', origin: 'vault' })).toBe(false);
    expect(canLinkConversationToIssue({ name: 'conv-a', releasedTo: 'env-other' })).toBe(false);
    expect(canLinkConversationToIssue({ name: 'conv-a', laneRole: 'builder' })).toBe(false);
    expect(canLinkConversationToIssue({ name: 'conv-a', laneKey: 'b' })).toBe(false);
    for (const prefix of ['agent', 'planning', 'specialist', 'strike', 'inspect']) {
      expect(canLinkConversationToIssue({ name: `${prefix}-x` })).toBe(false);
    }
  });

  it('is true for a plain local row', () => {
    expect(canLinkConversationToIssue({ name: 'conv-a', origin: 'local' })).toBe(true);
  });
});

describe('LinkIssueDialog (ac2-ac4)', () => {
  it('opens from the menu item and sends PATCH bodies for Link and Unlink', async () => {
    const onClose = vi.fn();
    render(
      <LinkIssueMenuItem conversation={{ name: 'conv-a', issueId: null, title: 'Chat' }} onClose={onClose} />,
    );
    fireEvent.click(screen.getByText('Link to ticket…'));
    expect(onClose).toHaveBeenCalled();
    expect(useLinkIssueDialogStore.getState().target).toEqual({ name: 'conv-a', issueId: null, title: 'Chat' });

    renderHost();
    await screen.findByRole('dialog', { name: 'Link to ticket' });
    expect(screen.getByText('Not linked to a ticket')).toBeInTheDocument();

    const input = screen.getByLabelText('Ticket key');
    fireEvent.change(input, { target: { value: 'PAN-7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/conv-a/issue',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ issueId: 'PAN-7' }) }),
    ));
  });

  it('sends { issueId: null } for Unlink on a linked row', async () => {
    act(() => openLinkIssueDialog({ name: 'conv-a', issueId: 'PAN-7', title: 'Chat' }));
    fetchMock.mockImplementation(async () => Response.json({ name: 'conv-a', issueId: null }));
    renderHost();
    await screen.findByRole('dialog', { name: 'Link to ticket' });
    expect(screen.getByText('Linked to PAN-7')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/conv-a/issue',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ issueId: null }) }),
    ));
  });

  it('shows the server error and keeps the dialog open (ac3)', async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: 'Invalid ticket key: x' }, { status: 400 }));
    act(() => openLinkIssueDialog({ name: 'conv-a', issueId: null, title: null }));
    renderHost();
    await screen.findByRole('dialog', { name: 'Link to ticket' });

    fireEvent.change(screen.getByLabelText('Ticket key'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid ticket key: x');
    expect(screen.getByRole('dialog', { name: 'Link to ticket' })).toBeInTheDocument();
  });

  it('renders the effects sentence (ac4)', async () => {
    act(() => openLinkIssueDialog({ name: 'conv-a', issueId: null, title: null }));
    renderHost();
    const dialog = await screen.findByRole('dialog', { name: 'Link to ticket' });
    expect(dialog).toHaveTextContent(
      "A linked conversation shows in the ticket's Conversation tab. Review feedback for the ticket may be delivered to this conversation when no work agent for the ticket is running, and while this conversation is live the Flywheel treats the ticket as busy. Its task and done tools act on this ticket.",
    );
  });
});
