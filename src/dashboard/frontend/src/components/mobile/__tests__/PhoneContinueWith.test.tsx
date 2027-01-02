/** PAN-8567: a chat goes on with another model in a new conversation, from the phone app. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useConnectionState } from '../../../lib/connectionState';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { conversationMessagesQueryKey } from '../../chat/useConversationMessagesStream';
import { mobileConversationsQuery } from '../mobileConversationList';
import { PhoneModelButton } from '../PhoneModelButton';

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

const native = globalThis as { __OVERDECK_NATIVE__?: boolean };
const chat = (extra: object = {}) => ({
  id: 2, name: 'conv-2', title: 'Newest chat', status: 'active', sessionAlive: true, claudeSessionId: 's-2', harness: 'claude-code', model: 'claude-opus-5-6', cwd: '/home/dev/alpha', issueId: null, ...extra,
}) as Conversation;
const MODELS = {
  anthropic: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', costPer1MTokens: 12 }],
  openai: [{ id: 'gpt-5.5', name: 'GPT-5.5', costPer1MTokens: 5 }, { id: 'gpt-5.5', name: 'GPT-5.5 — Codex', costPer1MTokens: 5, harness: 'codex' }],
  xai: [{ id: 'grok-4.7', name: 'Grok 4.7', costPer1MTokens: 4, harness: 'pi' }],
};
const FORK = '/api/conversations/conv-2/summary-fork';

let fork: () => Response | Promise<Response>;
let outcome: () => Response;
let posts: Array<Record<string, unknown>>;
let client: QueryClient;
const address = () => `${window.location.pathname}${window.location.search}`;

function openSheet(conversation: Conversation = chat()) {
  render(<QueryClientProvider client={client}><PhoneModelButton conversation={conversation} /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: /^Model / }));
  return within(screen.getByRole('dialog', { name: 'Model' }));
}
async function choose(name = /^GPT-5\.5(?! — Codex)/) {
  const sheet = openSheet();
  fireEvent.click(sheet.getByRole('button', { name: 'Continue with another model' }));
  fireEvent.click(await sheet.findByRole('button', { name }));
  return sheet;
}

beforeEach(() => {
  native.__OVERDECK_NATIVE__ = true;
  window.history.pushState(null, '', '/m?conversation=2');
  client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
  posts = [];
  fork = () => Response.json({ conversation: { id: 9, name: 'conv-9' } });
  outcome = () => Response.json({ forkStatus: null });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, window.location.origin);
    if (pathname === FORK) {
      posts.push(JSON.parse(String(init?.body)));
      return fork();
    }
    if (pathname === '/api/conversations/conv-9') return outcome();
    if (pathname === '/api/settings/available-models') return Response.json(MODELS);
    return Response.json({ models: [], favorites: [] });
  }));
});

afterEach(() => {
  cleanup();
  client.clear();
  delete native.__OVERDECK_NATIVE__;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('a started chat', () => {
  it('asks once more, sends one request with the model and the text, and opens the new chat', async () => {
    const sheet = await choose();
    expect(posts).toEqual([]);
    fireEvent.change(sheet.getByRole('textbox', { name: /^What should it do next/ }), { target: { value: ' Write the tests ' } });
    const go = sheet.getByRole('button', { name: 'Continue with GPT-5.5' });
    fireEvent.click(go);
    fireEvent.click(go);
    await waitFor(() => expect(address()).toBe('/m?conversation=9'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ model: 'gpt-5.5', forkMode: 'handoff', focus: 'Write the tests' });
    for (const key of ['harness', 'fresh', 'issueId', 'summaryModel']) expect(posts[0]).not.toHaveProperty(key);
  });

  it('names the program only when the model needs one', async () => {
    const sheet = await choose(/^GPT-5\.5 — Codex/);
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with GPT-5.5 — Codex' }));
    await waitFor(() => expect(posts).toEqual([expect.objectContaining({ model: 'gpt-5.5', harness: 'codex' })]));
  });

  it('starts a model of the xAI API on Pi, from a group of its own (PAN-8570)', async () => {
    const sheet = openSheet();
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with another model' }));
    const row = await sheet.findByRole('button', { name: /^Grok 4\.7/ });
    expect(sheet.getByText('xAI API (Grok)')).toBeInTheDocument();
    fireEvent.click(row);
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with Grok 4.7' }));
    await waitFor(() => expect(posts).toEqual([expect.objectContaining({ model: 'grok-4.7', harness: 'pi' })]));
  });

  it('opens the hand-off that runs already', async () => {
    fork = () => Response.json({ error: 'A handoff of conv-2 is still in progress.', code: 'handoff-in-progress', conversation: { id: 7, name: 'conv-7' } }, { status: 409 });
    const sheet = await choose();
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with GPT-5.5' }));
    expect(await sheet.findByRole('alert')).toHaveTextContent('A handoff of conv-2 is still in progress.');
    fireEvent.click(sheet.getByRole('button', { name: 'Open it' }));
    expect(address()).toBe('/m?conversation=7');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the page of a proxy', () => new Response('<html>', { status: 502 })],
  ])('says after %s that the new chat may exist, and sends nothing again', async (_name, answer) => {
    fork = answer;
    client.setQueryData(mobileConversationsQuery.queryKey, []);
    const sheet = await choose();
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with GPT-5.5' }));
    expect(await sheet.findByRole('alert')).toHaveTextContent('The machine did not answer. The new conversation may exist. Look in Chats first.');
    expect(posts).toHaveLength(1);
    expect(client.getQueryState(mobileConversationsQuery.queryKey)?.isInvalidated).toBe(true);
    expect(address()).toBe('/m?conversation=2');
    fireEvent.click(sheet.getByRole('button', { name: 'Look in Chats' }));
    expect(address()).toBe('/m?tab=conversations');
  });

  it('sends nothing while the machine cannot be reached', async () => {
    const sheet = await choose();
    const before = useConnectionState.getState();
    act(() => useConnectionState.setState({ serverReachable: false }));
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with GPT-5.5' }));
    expect(await sheet.findByRole('alert')).toHaveTextContent('Nothing was sent.');
    expect(posts).toEqual([]);
    act(() => useConnectionState.setState(before, true));
  });

  it('starts no second one from a sheet that was closed meanwhile, and does not leave the page', async () => {
    let answer = (_: Response) => {};
    fork = () => new Promise((resolve) => { answer = resolve; });
    const sheet = await choose();
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with GPT-5.5' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    fireEvent.click(sheet.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: /^Model / }));
    const again = within(screen.getByRole('dialog', { name: 'Model' }));
    fireEvent.click(again.getByRole('button', { name: 'Continue with another model' }));
    expect(await again.findByRole('button', { name: /^Claude Opus 5\.6/ })).toHaveAttribute('aria-disabled', 'true');
    expect(again.getByRole('status')).toHaveTextContent('Starting the new conversation…');
    await act(async () => answer(Response.json({ conversation: { id: 9, name: 'conv-9' } })));
    expect(posts).toHaveLength(1);
    expect(address()).toBe('/m?conversation=2');
  });

  it('says when the hand-off failed later', async () => {
    outcome = () => Response.json({ error: 'The author ran out of quota.' }, { status: 410 });
    const sheet = await choose();
    vi.useFakeTimers();
    fireEvent.click(sheet.getByRole('button', { name: 'Continue with GPT-5.5' }));
    await act(() => vi.advanceTimersByTimeAsync(3_100));
    expect(toasts.error).toHaveBeenCalledWith('Handoff failed: The author ran out of quota. No conversation was kept.', expect.anything());
  });
});

describe('a chat in which nothing was written', () => {
  it.each([[null, 'in the same folder'], ['PAN-5', 'for PAN-5']])('starts fresh on the tap, with its issue %s', async (issueId, words) => {
    client.setQueryData(conversationMessagesQueryKey('conv-2'), { messages: [], workLog: [], streaming: false });
    const sheet = openSheet(chat({ issueId }));
    expect(sheet.getByText(/^Nothing is written here yet/)).toHaveTextContent(words);
    fireEvent.click(await sheet.findByRole('button', { name: /^GPT-5\.5(?! — Codex)/ }));
    await waitFor(() => expect(address()).toBe('/m?conversation=9'));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ model: 'gpt-5.5', forkMode: 'handoff', fresh: true });
    expect(posts[0]!.issueId).toBe(issueId ?? undefined);
  });
});
