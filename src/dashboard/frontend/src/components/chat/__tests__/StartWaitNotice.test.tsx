/** PAN-8169 WI-4: one line, and one button for what only a person can do. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationStartWait } from '@overdeck/contracts';

import type { Conversation } from '../../CommandDeck/ConversationList';
import { StartWaitNotice } from '../StartWaitNotice';

const popoutTerminal = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/popoutTerminal', () => ({ popoutTerminal }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));
const native = vi.hoisted(() => ({ on: false }));
vi.mock('../../../lib/nativeShell', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/nativeShell')>()),
  isNativeShell: () => native.on,
}));

const idle = { block: null, job: { state: 'idle' } };
const targets = Object.fromEntries(['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode'].map((id) => [id, idle]));
let posts: string[];

beforeEach(() => {
  native.on = false;
  posts = [];
  popoutTerminal.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push(url);
      if (url.startsWith('/api/prereqs/terminals/')) return Response.json({ sessionName: 'setup-claude' });
      if (url.startsWith('/api/prereqs/installs/')) {
        return Response.json({ block: null, job: { state: 'running', trigger: 'button', startedAt: '', detail: null, missing: null } });
      }
      return Response.json({ name: 'fresh' });
    }
    return Response.json(url === '/api/prereqs/installs' ? { starting: false, targets } : {});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(wait: ConversationStartWait, conversation: Partial<Conversation> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <StartWaitNotice conversation={{ name: 'fresh', ...conversation } as Conversation} wait={wait} />
    </QueryClientProvider>,
  );
}

describe('StartWaitNotice', () => {
  it.each(['starting', 'working'] as const)('shows only the line while Overdeck is %s', (state) => {
    show({ state, line: 'Installing Claude Code, about 2 minutes', action: null });
    expect(screen.getByRole('status')).toHaveTextContent(/^Installing Claude Code, about 2 minutes$/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens the sign-in window', async () => {
    show({ state: 'needs-you', line: 'Your message goes out as soon as you are signed in', action: { kind: 'sign-in', terminal: 'claude', label: 'Sign in to Claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Claude' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('setup-claude', 'Sign in to Claude'));
    expect(posts).toEqual(['/api/prereqs/terminals/claude']);
  });

  it('installs an agent that Overdeck installs, once', async () => {
    show({ state: 'needs-you', line: 'Codex is not installed yet', action: { kind: 'tool', id: 'codex' } });
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    await waitFor(() => expect(posts).toEqual(['/api/prereqs/installs/codex']));
  });

  it.each([
    ['kimi', 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'],
    ['omp', 'https://github.com/can1357/oh-my-pi'],
    ['muse', 'https://dev.meta.ai/docs/muse-code'],
    ['grok', 'https://x.ai/cli'],
    ['agy', 'https://antigravity.google/'],
    ['prime-agent', 'https://www.npmjs.com/package/prime-agent'],
  ])('links the page of %s, which Overdeck does not install', (id, url) => {
    show({ state: 'needs-you', line: 'It is not installed yet', action: { kind: 'tool', id } });
    expect(screen.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', url);
  });

  it('tries again through the resume door', async () => {
    show({ state: 'failed', line: 'Claude Code did not start', action: { kind: 'retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts).toEqual(['/api/conversations/fresh/resume']));
  });

  it('links the place of a missing key', () => {
    show({ state: 'needs-you', line: 'OpenRouter needs an API key', action: { kind: 'settings', path: 'Settings → Providers → OpenRouter' } });
    expect(screen.getByRole('status')).toHaveTextContent('OpenRouter needs an API key');
    expect(screen.getByRole('status')).toHaveTextContent('Settings → Providers → OpenRouter');
    expect(screen.getByRole('status').querySelector('a, button')).not.toBeNull();
  });

  it.each([
    ['a linked machine', () => {}, { origin: 'linked' } as Partial<Conversation>],
    ['the phone app', () => { native.on = true; }, {}],
  ])('offers on %s only what works there', (_case, prepare, conversation) => {
    prepare();
    show({ state: 'needs-you', line: 'Your message goes out as soon as you are signed in', action: { kind: 'sign-in', terminal: 'claude', label: 'Sign in to Claude' } }, conversation);
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    show({ state: 'failed', line: 'Claude Code did not start', action: { kind: 'retry' } }, conversation);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
