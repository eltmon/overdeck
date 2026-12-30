import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { planNewConversation, postNewConversation } from '../postNewConversation';
import { useNewConversationDefaults } from '../newConversationDefaults';
import { useDashboardStore } from '../../../../lib/store';
import { loadDraft } from '../../../../lib/composerDraft';
import { readFirstMessage, resetFirstMessages } from '../../../../lib/firstMessage';
import { takePendingComposerCommand } from '../../../../lib/pendingComposerCommand';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }));

let client: QueryClient;
let response: { ok: boolean; status: number; body: unknown };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  response = { ok: true, status: 200, body: { id: 42, name: 'new-conv', title: 'Agent' } };
  fetchMock = vi.fn(async () => ({ ok: response.ok, status: response.status, json: async () => response.body }));
  vi.stubGlobal('fetch', fetchMock);
  useNewConversationDefaults.setState({ model: 'claude-sonnet-4-6', harness: 'claude-code', effort: 'high' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetFirstMessages();
  useDashboardStore.setState({ planUsage: null } as Parameters<typeof useDashboardStore.setState>[0]);
});

// PAN-6057 WI-25: a plan-usage snapshot whose Claude weekly window is used up.
function exhaustedClaude() {
  const account = (provider: string, limitReached: boolean) => ({
    key: `${provider}:native`, provider, label: provider, email: null, isNative: true, plan: null, status: 'ok' as const, error: null,
    stale: false, source: 'oauth' as const, checkedAt: null, lastGoodAt: null, credits: null, breakdown: [], routingRank: null,
    windows: [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: limitReached ? 100 : 10, resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), windowMinutes: 10080, modelScope: null, limitReached }],
  });
  return {
    generatedAt: '2026-12-05T12:00:00.000Z', refreshMinutes: 5, claudePolling: true,
    providers: (['claude', 'codex'] as const).map((id) => ({ id, name: id, plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: `${id}:native`, accounts: [account(id, id === 'claude')] })),
  };
}

describe('planNewConversation', () => {
  it('carries model, harness, effort, project and the trimmed message', () => {
    const plan = planNewConversation(client, { projectKey: 'proj', message: '  hi  ' });
    expect(plan.payload).toMatchObject({ model: 'claude-sonnet-4-6', harness: 'claude-code', effort: 'high', projectKey: 'proj', message: 'hi' });
    expect(plan.model).toBe('claude-sonnet-4-6');
    expect(plan.harness).toBe('claude-code');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('carries the issue and its folder, and no folder when there is none (PAN-8026)', () => {
    expect(planNewConversation(client, { projectKey: 'proj', extras: { issueId: 'PAN-1', cwd: '/repo/workspaces/feature-pan-1' } }).payload)
      .toMatchObject({ projectKey: 'proj', issueId: 'PAN-1', cwd: '/repo/workspaces/feature-pan-1' });
    expect(planNewConversation(client, { projectKey: 'proj', extras: { issueId: 'PAN-1' } }).payload).not.toHaveProperty('cwd');
  });

  it('omits the harness and reports fallbackFrom when the default plan is used up', () => {
    useDashboardStore.setState({ planUsage: exhaustedClaude() } as Parameters<typeof useDashboardStore.setState>[0]);
    client.setQueryData(['settings'], { usage: { fallback_model: 'gpt-5.6' } });
    const plan = planNewConversation(client, { projectKey: 'proj' });
    expect(plan.harness).toBeUndefined();
    expect(plan.payload).not.toHaveProperty('harness');
    expect(plan.fallbackFrom).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('postNewConversation', () => {
  it('sends the planned payload and returns the conversation', async () => {
    const conv = await postNewConversation(client, { projectKey: 'proj', message: 'hi' });
    expect(conv).toEqual({ id: 42, name: 'new-conv', title: 'Agent' });
    const post = fetchMock.mock.calls.find(([url, init]) => url === '/api/conversations' && init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ model: 'claude-sonnet-4-6', harness: 'claude-code', projectKey: 'proj', message: 'hi' });
  });

  it('rejects with the server error text', async () => {
    response = { ok: false, status: 500, body: { error: 'boom' } };
    await expect(postNewConversation(client, { projectKey: 'proj' })).rejects.toThrow('boom');
  });

  // PAN-7143: the first message is kept in the browser until the transcript has it.
  function firstMessageKeys(): string[] {
    return Object.keys(localStorage).filter((key) => key.startsWith('overdeck:first-message:'));
  }

  it('stores the trimmed multiline first message under the created name before it resolves', async () => {
    const conv = await postNewConversation(client, { projectKey: 'proj', message: '  line one\nline two\nline three \n' });
    expect(conv.name).toBe('new-conv');
    expect(readFirstMessage('new-conv')?.body).toBe('line one\nline two\nline three');
    expect(firstMessageKeys()).toEqual(['overdeck:first-message:new-conv']);
  });

  it('stores the moved attachment paths from the create response', async () => {
    response = { ok: true, status: 200, body: { id: 42, name: 'new-conv', attachments: ['/conv/new-conv/shot.png'] } };
    await postNewConversation(client, { message: 'see /drafts/d1/shot.png', extras: { attachments: ['/drafts/d1/shot.png'], draftId: 'd1' } });
    expect(readFirstMessage('new-conv')).toMatchObject({ body: 'see /conv/new-conv/shot.png', attachments: ['/conv/new-conv/shot.png'] });
  });

  it('leaves a /pan command in the new conversation\'s composer, and out of the request (PAN-7493)', async () => {
    await postNewConversation(client, { projectKey: 'proj', extras: { command: '/pan status' } });
    const [, init] = fetchMock.mock.calls[0]!;
    expect(String(init.body)).not.toContain('/pan status');
    expect(loadDraft('new-conv')).toBe('/pan status');
    expect(takePendingComposerCommand('new-conv')).toBe('/pan status');
    expect(firstMessageKeys()).toEqual([]);
  });

  it('stores nothing without a message', async () => {
    await postNewConversation(client, { projectKey: 'proj' });
    expect(firstMessageKeys()).toEqual([]);
  });

  it('stores nothing when the server refuses the create', async () => {
    response = { ok: false, status: 400, body: { error: 'too long' } };
    await expect(postNewConversation(client, { projectKey: 'proj', message: 'hello' })).rejects.toThrow('too long');
    expect(firstMessageKeys()).toEqual([]);
  });
});
