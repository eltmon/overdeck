/** PAN-8567: the model button of the phone app and the view behind it. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_QUERY_CLIENT_OPTIONS } from '../../../lib/queryClientOptions';
import type { Conversation } from '../../CommandDeck/ConversationList';
import { PhoneModelButton } from '../PhoneModelButton';

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));

const native = globalThis as { __OVERDECK_NATIVE__?: boolean };
const chat = (extra: object = {}) => ({
  id: 2, name: 'conv-2', title: 'Newest chat', status: 'active', sessionAlive: true, claudeSessionId: 's-2', harness: 'claude-code', model: 'claude-opus-5-6', cwd: '/home/dev/alpha', ...extra,
}) as Conversation;

const MODELS = {
  anthropic: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', costPer1MTokens: 12 }, { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', costPer1MTokens: 6 }],
  openai: [{ id: 'gpt-5.5', name: 'GPT-5.5', costPer1MTokens: 5 }, { id: 'gpt-6.2', name: 'GPT-6.2', costPer1MTokens: 9 }],
};
const yes = { allowed: true };
const no = { allowed: false };
const DECISIONS = {
  'claude-opus-5-6': { 'claude-code': yes, pi: no }, 'claude-sonnet-5-6': { 'claude-code': yes, pi: no },
  'gpt-5.5': { 'claude-code': no, pi: yes, codex: yes }, 'gpt-6.2': { 'claude-code': no, pi: yes, codex: yes },
};

let answers: Record<string, () => Response | Promise<Response>>;
let requests: Array<{ method: string; path: string; body: unknown }>;
let client: QueryClient;
const sent = (method: string) => requests.filter((request) => request.method === method);

async function openView(conversation: Conversation, agentId?: string) {
  render(<QueryClientProvider client={client}><PhoneModelButton conversation={conversation} agentId={agentId} /></QueryClientProvider>);
  expect(requests).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: /^Model / }));
  return within(screen.getByRole('dialog', { name: 'Model' }));
}

beforeEach(() => {
  native.__OVERDECK_NATIVE__ = true;
  // The options of the app: they send a change again after a network error, unless it says no.
  client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
  requests = [];
  answers = {
    '/api/settings/available-models': () => Response.json(MODELS),
    '/api/settings/openrouter/models': () => Response.json({ error: 'no key' }, { status: 403 }),
    '/api/settings/harness-policy': () => Response.json({ decisions: DECISIONS }),
    '/api/conversations/conv-2/switch-model': () => Response.json({}),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, window.location.origin);
    requests.push({ method: init?.method ?? 'GET', path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return answers[pathname]?.() ?? Response.json({ error: 'not found' }, { status: 404 });
  }));
});

afterEach(() => {
  cleanup();
  client.clear();
  delete native.__OVERDECK_NATIVE__;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('a chat that has not started', () => {
  const waiting = chat({ claudeSessionId: null, sessionAlive: false });

  it('takes another model, with a program that may run it', async () => {
    const view = await openView(waiting);
    fireEvent.click(await view.findByRole('button', { name: /^GPT-5\.5/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent('POST')).toEqual([{ method: 'POST', path: '/api/conversations/conv-2/switch-model', body: { model: 'gpt-5.5', harness: 'pi' } }]);
  });

  it('marks the model it has, and a tap on it sends nothing', async () => {
    const view = await openView(waiting);
    const now = await view.findByRole('button', { name: /^Claude Opus 5\.6/ });
    expect(now).toHaveAttribute('aria-current', 'true');
    expect(now).toHaveTextContent('Used now');
    fireEvent.click(now);
    expect(sent('POST')).toEqual([]);
  });

  it('shows why the key cannot use a model, and a tap on it sends nothing (PAN-8570)', async () => {
    const reason = 'Not available for this xAI key. Needs beta access from xAI: the model list of this key does not have grok-5-beta.';
    answers['/api/settings/available-models'] = () => Response.json({ ...MODELS, xai: [{ id: 'grok-5-beta', name: 'Grok 5 (beta)', costPer1MTokens: 2, harness: 'pi' }] });
    answers['/api/settings/harness-policy'] = () => Response.json({ decisions: { ...DECISIONS, 'grok-5-beta': { pi: yes } } });
    answers['/api/settings/model-access'] = () => Response.json({ unavailable: { 'grok-5-beta': reason } });
    const view = await openView(waiting);
    const row = await view.findByRole('button', { name: /^Grok 5 \(beta\)/ });

    await waitFor(() => expect(row).toHaveTextContent(reason));
    expect(row).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(row);
    expect(sent('POST')).toEqual([]);
  });

  it('shows why the machine refused', async () => {
    answers['/api/conversations/conv-2/switch-model'] = () => Response.json({ error: 'Harness not allowed for this model' }, { status: 400 });
    const view = await openView(waiting);
    fireEvent.click(await view.findByRole('button', { name: /^GPT-5\.5/ }));
    expect(await view.findByRole('alert')).toHaveTextContent('Harness not allowed for this model');
  });

  it('sends the change once when no answer comes', async () => {
    answers['/api/conversations/conv-2/switch-model'] = () => Promise.reject(new TypeError('Failed to fetch'));
    const view = await openView(waiting);
    fireEvent.click(await view.findByRole('button', { name: /^GPT-5\.5/ }));
    expect(await view.findByRole('alert')).toHaveTextContent('The machine did not answer. The model may have changed');
    expect(sent('POST')).toHaveLength(1);
  });
});

describe('a running Pi', () => {
  it('lists only what Pi may run, and keeps the program', async () => {
    const view = await openView(chat({ harness: 'pi', model: 'gpt-6.2' }));
    const row = await view.findByRole('button', { name: /^GPT-5\.5/ });
    expect(view.queryByRole('button', { name: /^Claude/ })).toBeNull();
    fireEvent.click(row);
    await waitFor(() => expect(sent('POST')).toEqual([{ method: 'POST', path: '/api/conversations/conv-2/switch-model', body: { model: 'gpt-5.5', harness: 'pi' } }]));
  });

  it('says that the lists could not be read, and reads them again', async () => {
    answers['/api/settings/harness-policy'] = () => Response.json({ error: 'insufficient_scope' }, { status: 403 });
    const view = await openView(chat({ harness: 'pi', model: 'gpt-6.2' }));
    expect(await view.findByRole('alert')).toHaveTextContent('Couldn’t load the models.');
    answers['/api/settings/harness-policy'] = () => Response.json({ decisions: DECISIONS });
    fireEvent.click(view.getByRole('button', { name: 'Load the models again' }));
    expect(await view.findByRole('button', { name: /^GPT-5\.5/ })).toBeInTheDocument();
  });
});

describe('a chat whose model is fixed', () => {
  it('says so and offers to continue with another one, without reading a list', async () => {
    const view = await openView(chat());
    expect(view.getAllByRole('definition').map((fact) => fact.textContent)).toEqual(['Opus 5.6', 'Claude Code']);
    expect(view.getByText('The model is fixed once a conversation starts.')).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Continue with another model' })).toBeInTheDocument();
    expect(requests).toEqual([]);
  });

  it.each([
    ['an agent', {}, 'agent-1', "An agent's model is fixed when it starts."],
    ['a linked chat', { origin: 'linked' }, undefined, 'Change the model on the computer that has this conversation.'],
    ['a starting chat', { forkStatus: 'spawning' }, undefined, 'It is still starting. Look again later.'],
  ])('offers nothing for %s', async (_name, extra, agentId, words) => {
    const view = await openView(chat(extra), agentId);
    expect(view.getByText(words)).toBeInTheDocument();
    expect(view.getAllByRole('button')).toHaveLength(1);
  });

  it('names the default when no model is stored', async () => {
    const view = await openView(chat({ model: null, harness: null }));
    expect(view.getAllByRole('definition').map((fact) => fact.textContent)).toEqual(['The default model', 'Claude Code']);
  });
});
