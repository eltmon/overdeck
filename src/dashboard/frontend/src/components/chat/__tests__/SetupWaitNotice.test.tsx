/** PAN-8132: what a waiting conversation says, and what its button does. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SetupWait } from '../../CommandDeck/conversation-types';
import { FirstMessageNotice } from '../FirstMessageNotice';
import { StartingView } from '../StartingView';

const { popoutTerminal } = vi.hoisted(() => ({ popoutTerminal: vi.fn() }));
vi.mock('../../../lib/popoutTerminal', () => ({ popoutTerminal }));
vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({}) }));

const SINCE = '2026-12-30T20:00:00.000Z';
const TOOLS: SetupWait = { blocker: 'tools', agent: null, since: SINCE };
const INSTALL: SetupWait = { blocker: 'coding-agent', agent: 'claude', since: SINCE };
const SIGN_IN: SetupWait = { blocker: 'sign-in', agent: 'claude', since: SINCE };
const NAMES = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode'];

let jobs: Record<string, object>;
let posts: string[];

function show(setupWait: SetupWait) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FirstMessageNotice
        conversationName="first one" setupWait={setupWait} spawnError="claude not found" starting historyError={null} fetchFailed={false}
        ended={false} transcriptMissing={false} onRetry={() => {}}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jobs = {};
  posts = [];
  popoutTerminal.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(url);
    const body = url.startsWith('/api/prereqs/terminals/') ? { sessionName: 'reauth-1' }
      : url === '/api/prereqs/installs' ? { targets: Object.fromEntries(NAMES.map((name) => [name, { block: null, job: jobs[name] ?? { state: 'idle' } }])) }
        : { block: null, job: { state: 'idle' } };
    return { ok: true, status: 200, json: async () => body };
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SetupWaitNotice', () => {
  it('installs Claude Code, and says the message is kept instead of the spawn error', async () => {
    show(INSTALL);
    expect(screen.getByText('Claude Code is not installed yet. Your message is kept and sent when it is.')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to start/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Install Claude Code' }));
    await waitFor(() => expect(posts).toEqual(['/api/prereqs/installs/claude']));
  });

  it('opens the sign-in window', async () => {
    show(SIGN_IN);
    expect(screen.getByText('Sign in to Claude Code to go on. Your message is kept and sent after that.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(popoutTerminal).toHaveBeenCalledWith('reauth-1', 'Claude Code'));
    expect(posts).toEqual(['/api/prereqs/terminals/claude']);
  });

  it('starts anyway for a sign-in that Overdeck cannot see', async () => {
    show(SIGN_IN);
    fireEvent.click(screen.getByRole('button', { name: 'Start anyway' }));
    expect(await screen.findByRole('button', { name: 'Starting…' })).toBeDisabled();
    expect(posts).toEqual(['/api/conversations/first%20one/resume']);
  });

  it('offers Try again for the tools only while no job runs, with the reason of the last one', async () => {
    jobs = { tools: { state: 'failed', trigger: 'boot', startedAt: SINCE, finishedAt: SINCE, message: 'Could not download Git.' } };
    show(TOOLS);
    expect(await screen.findByText('Could not download Git.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(posts).toEqual(['/api/prereqs/installs/tools', '/api/prereqs/installs/herdr']));
    cleanup();

    jobs = { tools: { state: 'running', trigger: 'boot', startedAt: SINCE, detail: null, missing: null } };
    show(TOOLS);
    expect(await screen.findByText('Installing…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('StartingView', () => {
  it('shows the same notice in a browser that does not have the message', () => {
    render(<QueryClientProvider client={new QueryClient()}><StartingView conversationName="first" setupWait={SIGN_IN} /></QueryClientProvider>);
    expect(screen.getByText('Waiting for setup')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('says Starting… otherwise', () => {
    render(<StartingView conversationName="first" />);
    expect(screen.getByText('Starting…')).toBeInTheDocument();
  });
});
