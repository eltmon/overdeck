/** PAN-8026 (WI-4) — the message box under every tab of an issue. */
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../chat/useConversationMessagesStream', () => ({
  conversationMessagesQueryKey: (name: string) => ['conversation-messages', name] as const,
  useConversationMessagesStream: () => ({ enabled: false, receivedFirstPayload: false }),
}));

import { resetComposerStore } from '../../lib/composerStore';
import { useConnectionState } from '../../lib/connectionState';
import { loadDraft } from '../../lib/composerDraft';
import { resetFirstMessageDrafts } from '../../lib/firstMessageDraft';
import type { SessionAgent } from '../../lib/agentConversation';
import { writeInEditor } from '../../test-utils/promptEditor';
import { DialogProvider } from '../DialogProvider';
import { useNewConversationDefaults } from '../frame/deck/newConversationDefaults';
import { resolveIssueTab } from '../issue-detail/issueTabs';
import type { IssueConversation } from '../issue-detail/useIssueConversations';
import { IssueMessageDock } from './IssueMessageDock';
import { shownSession } from './shownSession';

const AT = '2026-12-29T10:00:00.000Z';
const AGENT: SessionAgent = { id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', status: 'running', startedAt: AT, model: 'claude-opus-5', harness: 'claude-code', workspace: '/repo/workspaces/feature-pan-1' };
const CONVERSATION = {
  id: 7, name: 'conv-seven', tmuxSession: 'conv-conv-seven', title: 'Fix the login', status: 'active', cwd: '/repo', issueId: 'PAN-1',
  createdAt: AT, endedAt: null, lastAttachedAt: null, sessionAlive: true, model: 'claude-opus-5', harness: 'claude-code',
} as unknown as IssueConversation;

let sendStatus: number;
let workspace: Record<string, unknown>;
let createAnswer: () => Response;
let requests: Array<{ url: string; body: Record<string, unknown> }>;

const messagePosts = () => requests.filter(({ url }) => /\/message$/.test(url));
const creations = () => requests.filter(({ url }) => url === '/api/conversations').map(({ body }) => body);

beforeEach(() => {
  localStorage.clear();
  resetComposerStore();
  useNewConversationDefaults.setState({ model: 'claude-sonnet-4-6', harness: 'claude-code', effort: 'high' });
  sendStatus = 200;
  workspace = { exists: true, issueId: 'PAN-1', path: '/repo/workspaces/feature-pan-1' };
  createAnswer = () => Response.json({ ...CONVERSATION, id: 9, name: 'new-conv', title: 'New', sessionAlive: false }, { status: 201 });
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      requests.push({ url, body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown> });
      if (url === '/api/conversations') return createAnswer();
      if (/\/message$/.test(url)) return sendStatus === 200 ? Response.json({ ok: true, success: true }) : Response.json({ error: 'The session is busy.', deliveryUnknown: false }, { status: sendStatus });
      return Response.json({});
    }
    if (url === '/api/workspaces/PAN-1') return Response.json(workspace);
    if (/\/(messages|conversation)(\?|$)/.test(url)) return Response.json({ messages: [], workLog: [], streaming: false });
    if (url.startsWith('/api/conversations')) return Response.json([]);
    return Response.json({});
  }));
});
afterEach(() => {
  cleanup();
  resetFirstMessageDrafts();
  vi.unstubAllGlobals();
});

interface Scene { tab?: string; agents?: SessionAgent[]; conversations?: IssueConversation[]; selectedId?: string | null; listsLoaded?: boolean; projectKey?: string | null }

function renderDock({ tab: first = 'overview', agents = [], conversations = [], selectedId = agents[0]?.id ?? conversations[0]?.name ?? null, listsLoaded = true, projectKey = 'overdeck' }: Scene = {}) {
  const onOpenConversation = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Host() {
    const [tab, setTab] = useState(first);
    const at = resolveIssueTab(tab)!;
    return (
      <>
        {['overview', 'tasks', 'conversation'].map((id) => <button key={id} onClick={() => setTab(id)}>{`tab ${id}`}</button>)}
        <IssueMessageDock issueId="PAN-1" entry={at.entry} view={at.view} session={shownSession(agents, conversations, selectedId)} listsLoaded={listsLoaded} projectKey={projectKey} onOpenConversation={onOpenConversation} />
      </>
    );
  }
  render(<QueryClientProvider client={client}><DialogProvider><Host /></DialogProvider></QueryClientProvider>);
  return { onOpenConversation, client };
}

const field = () => document.querySelector<HTMLElement>('[contenteditable]')!;
const write = (text: string) => writeInEditor(field(), text);
const enter = () => fireEvent.keyDown(field(), { key: 'Enter' });

describe('the box of a live session', () => {
  it('sends to the agent that the Conversation tab shows, and says where the answer is', async () => {
    const { onOpenConversation } = renderDock({ agents: [AGENT] });
    expect(screen.getByText('To Work agent')).toBeInTheDocument();
    write('Use the left path');
    enter();
    await waitFor(() => expect(messagePosts()).toHaveLength(1));
    expect(messagePosts()[0]).toMatchObject({ url: '/api/agents/agent-pan-1/message', body: { message: 'Use the left path' } });
    expect(await screen.findByText('Sent.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'See the conversation' }));
    expect(onOpenConversation).toHaveBeenCalledWith('agent-pan-1');
  });

  it('sends to a linked conversation by its own name', async () => {
    renderDock({ conversations: [CONVERSATION] });
    expect(screen.getByText('To Fix the login')).toBeInTheDocument();
    write('Go on');
    enter();
    await waitFor(() => expect(messagePosts().map(({ url }) => url)).toEqual(['/api/conversations/conv-seven/message']));
  });

  it('keeps a draft when another tab opens', async () => {
    renderDock({ agents: [AGENT] });
    write('Half a thou');
    await waitFor(() => expect(loadDraft('agent-pan-1')).toBe('Half a thou'));
    fireEvent.click(screen.getByText('tab conversation'));
    expect(field()).toBeNull();
    fireEvent.click(screen.getByText('tab tasks'));
    expect(field()).toHaveTextContent('Half a thou');
  });

  it('keeps a typed text with its own issue (PAN-8033)', async () => {
    const second: SessionAgent = { ...AGENT, id: 'agent-pan-2', issueId: 'PAN-2' };
    const at = resolveIssueTab('overview')!;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Host() {
      const [agent, setAgent] = useState(AGENT);
      return (
        <>
          {[AGENT, second].map((each) => <button key={each.id} onClick={() => setAgent(each)}>{`open ${each.issueId}`}</button>)}
          <IssueMessageDock issueId={agent.issueId!} entry={at.entry} view={at.view} session={shownSession([agent], [], agent.id)} listsLoaded projectKey="overdeck" onOpenConversation={vi.fn()} />
        </>
      );
    }
    render(<QueryClientProvider client={client}><DialogProvider><Host /></DialogProvider></QueryClientProvider>);
    write('Use the blue one');
    await waitFor(() => expect(loadDraft('agent-pan-1')).toBe('Use the blue one'));
    fireEvent.click(screen.getByText('open PAN-2'));
    await waitFor(() => expect(field()).not.toHaveTextContent('Use the blue one'));
    fireEvent.click(screen.getByText('open PAN-1'));
    await waitFor(() => expect(field()).toHaveTextContent('Use the blue one'));
  });

  it('shows why a send failed, with Resend and Discard', async () => {
    sendStatus = 503;
    renderDock({ agents: [AGENT] });
    write('Use the left path');
    enter();
    expect(await screen.findByText('The session is busy.')).toBeInTheDocument();
    expect(screen.queryByText('Sent.')).not.toBeInTheDocument();
    sendStatus = 200;
    fireEvent.click(screen.getByRole('button', { name: 'Resend' }));
    await waitFor(() => expect(messagePosts()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText('The session is busy.')).not.toBeInTheDocument());
  });

  it('discards a failed message', async () => {
    sendStatus = 503;
    renderDock({ agents: [AGENT] });
    write('Use the left path');
    enter();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(screen.queryByText('The session is busy.')).not.toBeInTheDocument();
  });

  it('shows a message written during a restart in the normal bubble, with Cancel as its only button (PAN-8450)', async () => {
    useConnectionState.setState({ serverReachable: false, streamLive: false, restarting: true });
    try {
      renderDock({ agents: [AGENT] });
      write('held ping');
      enter();
      expect(await screen.findByText(/Goes out when Overdeck is back, in a few seconds/)).toBeInTheDocument();
      const held = document.querySelector<HTMLElement>('[data-failed-messages]')!;
      expect(held).toHaveTextContent('held ping');
      expect(within(held).getAllByRole('button')).toHaveLength(1);
      expect(held.querySelector('[class*="failedMessage"]')).toBeNull();
      expect(messagePosts()).toHaveLength(0);
      fireEvent.click(within(held).getByRole('button', { name: 'Cancel this message' }));
      await waitFor(() => expect(document.querySelector('[data-failed-messages]')).toBeNull());
      expect(field()).toHaveTextContent('held ping');
    } finally {
      useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false });
    }
  });

  it('waits with a conversation that still starts instead of calling it ended', () => {
    renderDock({ conversations: [{ ...CONVERSATION, sessionAlive: false, createdAt: new Date().toISOString() }] });
    expect(screen.getByText('To Fix the login')).toBeInTheDocument();
  });

  it('writes to a conversation that waits for its start, however old it is (PAN-8169)', () => {
    renderDock({ conversations: [{ ...CONVERSATION, sessionAlive: false, spawnError: 'boom', startWait: { state: 'working', line: 'Installing Claude Code', action: null } }] });
    expect(screen.getByText('Installing Claude Code')).toBeInTheDocument();
    expect(screen.queryByText(/has ended/)).not.toBeInTheDocument();
  });

  it('still says what the start waits for after a message was kept (PAN-8248)', async () => {
    const waiting = (line: string): IssueConversation => ({ ...CONVERSATION, sessionAlive: false, startWait: { state: 'working', line, action: null } });
    const at = resolveIssueTab('overview')!;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const dock = (line: string) => (
      <QueryClientProvider client={client}>
        <DialogProvider>
          <IssueMessageDock issueId="PAN-1" entry={at.entry} view={at.view} session={shownSession([], [waiting(line)], 'conv-seven')} listsLoaded projectKey="overdeck" onOpenConversation={vi.fn()} />
        </DialogProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(dock('Installing Claude Code'));
    expect(screen.getByText('Installing Claude Code')).toBeInTheDocument();
    write('Also the sign-up page');
    enter();
    expect(await screen.findByText('Kept. Installing Claude Code')).toBeInTheDocument();
    rerender(dock('Starting Claude Code'));
    expect(screen.getByText('Kept. Starting Claude Code')).toBeInTheDocument();
  });
});

describe('the first message', () => {
  it('starts a conversation about the issue in its workspace, and opens it', async () => {
    const { onOpenConversation, client } = renderDock();
    expect(screen.getByText('No agent works on it. A message starts a conversation about PAN-1.')).toBeInTheDocument();
    write('What is left to do?');
    enter();
    await waitFor(() => expect(onOpenConversation).toHaveBeenCalledWith('new-conv'));
    expect(creations()).toEqual([expect.objectContaining({
      issueId: 'PAN-1', projectKey: 'overdeck', cwd: '/repo/workspaces/feature-pan-1', message: 'What is left to do?', model: 'claude-sonnet-4-6', harness: 'claude-code',
    })]);
    expect(client.getQueryData<Array<{ name: string }>>(['conversations'])?.[0]?.name).toBe('new-conv');
    expect(loadDraft('issue:PAN-1')).toBe('');
  });

  it('starts in the project folder when the issue has no workspace', async () => {
    workspace = { exists: false, issueId: 'PAN-1' };
    renderDock();
    write('Hello');
    enter();
    await waitFor(() => expect(creations()).toHaveLength(1));
    expect(creations()[0]).not.toHaveProperty('cwd');
  });

  it('names the session that has ended', () => {
    renderDock({ agents: [{ ...AGENT, status: 'stopped' }] });
    expect(screen.getByText('Work agent has ended. A message starts a new conversation about PAN-1.')).toBeInTheDocument();
  });

  it('keeps the text and says why when the conversation could not start', async () => {
    createAnswer = () => Response.json({ error: 'The model is not available.' }, { status: 400 });
    const { onOpenConversation } = renderDock();
    write('Hello');
    enter();
    expect(await screen.findByRole('alert')).toHaveTextContent('The model is not available.');
    expect(field()).toHaveTextContent('Hello');
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it('starts nothing from an empty box, or for an issue without a project', async () => {
    renderDock({ projectKey: null });
    enter();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    write('Hello');
    enter();
    expect(await screen.findByRole('alert')).toHaveTextContent('Overdeck does not know the project of PAN-1.');
    expect(creations()).toEqual([]);
  });

  it('claims nothing before the sessions are known', () => {
    renderDock({ listsLoaded: false });
    expect(screen.queryByTestId('issue-message-dock')).not.toBeInTheDocument();
  });
});

it('says that a session runs on another machine, and opens it', () => {
  const { onOpenConversation } = renderDock({ conversations: [{ ...CONVERSATION, origin: 'linked' }] });
  expect(screen.getByText('It runs on another machine.')).toBeInTheDocument();
  expect(field()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(onOpenConversation).toHaveBeenCalledWith('conv-seven');
});
