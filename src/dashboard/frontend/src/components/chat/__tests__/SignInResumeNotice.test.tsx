/** PAN-7429: the notice for Codex messages that failed on an expired sign-in, and its Continue button. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { SignInResumeNotice } from '../SignInResumeNotice';

type SignInRun = { messageCount: number | null; workMayHaveBegun: boolean };

function conversation(signInRun: SignInRun | undefined, at = '2026-12-23T20:44:00.000Z'): Conversation {
  return {
    id: 1, name: 'codex a', tmuxSession: 'conv-codex-a', status: 'active', cwd: '/p', issueId: null,
    createdAt: '2026-12-23T20:00:00.000Z', endedAt: null, lastAttachedAt: null, sessionAlive: true, title: 'Codex',
    providerError: { message: 'text', at, ...(signInRun ? { signInRun } : {}) },
  };
}

let client: QueryClient;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  client = new QueryClient();
  fetchMock = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const tree = (conv: Conversation) => <QueryClientProvider client={client}><SignInResumeNotice conversation={conv} /></QueryClientProvider>;
const notice = () => screen.queryByTestId('sign-in-resume-notice');
const button = () => screen.getByRole<HTMLButtonElement>('button');

describe('SignInResumeNotice (PAN-7429)', () => {
  it.each<[string, SignInRun, string]>([
    ['begun work', { messageCount: 1, workMayHaveBegun: true }, 'Codex is signed in again. The stopped turn may have done some work, so it was not continued.'],
    ['one message', { messageCount: 1, workMayHaveBegun: false }, 'Codex is signed in again. One message has no answer yet.'],
    ['two messages', { messageCount: 2, workMayHaveBegun: false }, 'Codex is signed in again. Your last messages have no answer yet.'],
    ['an unknown count', { messageCount: null, workMayHaveBegun: false }, 'Codex is signed in again. Your last messages have no answer yet.'],
  ])('says what waits: %s', (_name, run, text) => {
    render(tree(conversation(run)));
    expect(notice()).toHaveTextContent(text);
    expect(button()).toHaveTextContent('Continue');
  });

  it('renders nothing without a failed run, also when the sign-in is still broken', () => {
    render(tree(conversation(undefined)));
    expect(notice()).toBeNull();
    cleanup();
    render(tree({ ...conversation(undefined), providerError: null }));
    expect(notice()).toBeNull();
  });

  it('posts afterSignIn, shows Continuing…, then hides until a new failure', async () => {
    let answer = (_response: Response) => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const run = { messageCount: 1, workMayHaveBegun: true };
    const view = render(tree(conversation(run)));
    fireEvent.click(button());
    await waitFor(() => expect(button()).toHaveTextContent('Continuing…'));
    expect(button().disabled).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/conversations/codex%20a/resume');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ afterSignIn: true });

    answer(Response.json({ ok: true }));
    await waitFor(() => expect(notice()).toBeNull());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    view.rerender(tree(conversation(run)));
    expect(notice()).toBeNull();
    view.rerender(tree(conversation(run, '2026-12-23T21:00:00.000Z')));
    expect(notice()).not.toBeNull();
    expect(button()).toHaveTextContent('Continue');
  });

  it('shows the error of a refusal and accepts another press', async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ error: 'Sign in to Codex first.', code: 'sign-in-needed' }, { status: 409 }));
    render(tree(conversation({ messageCount: 1, workMayHaveBegun: false })));
    fireEvent.click(button());
    await waitFor(() => expect(notice()).toHaveTextContent('Sign in to Codex first.'));
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    await waitFor(() => expect(notice()).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
