/** PAN-7431 WI-4: the New conversation dialog with the real pickers and a Gemini model. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

import { useDashboardStore } from '../../../lib/store';
import { HARNESS_OPTIONS, invalidateAvailableModelsCache } from '../../shared/ModelPicker';
import { NewConversationDialogHost } from '../NewConversationDialog';
import { openNewConversationDialog, useNewConversationDialogStore } from '../newConversationDialogStore';

const REASON = 'Gemini models run only through Antigravity. Select the Antigravity harness.';
const CATALOG = {
  anthropic: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', costPer1MTokens: 12 }],
  google: [{ id: 'gemini-4-argon', name: 'Gemini 4 Argon — Antigravity', baseName: 'Gemini 4 Argon', costPer1MTokens: 10, harness: 'antigravity' }],
};
const DECISIONS = {
  'claude-opus-5-5': Object.fromEntries(HARNESS_OPTIONS.map(({ id }) => [id, { allowed: true }])),
  'gemini-4-argon': Object.fromEntries(HARNESS_OPTIONS.map(({ id }) => [id, id === 'antigravity' ? { allowed: true } : { allowed: false, reason: REASON }])),
};

let posts: Array<Record<string, unknown>>;

beforeEach(() => {
  posts = [];
  localStorage.clear();
  invalidateAvailableModelsCache();
  useNewConversationDialogStore.setState({ open: false, projectKey: undefined });
  useDashboardStore.setState({ issuesRaw: [] } as Parameters<typeof useDashboardStore.setState>[0]);
  const ok = (body: unknown, status = 200) => ({ ok: true, status, json: async () => body });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url === '/api/conversations') {
      posts.push(JSON.parse(String(init.body)));
      return ok({ id: 77, name: 'swift-otter' }, 201);
    }
    if (url === '/api/settings/available-models') return ok(CATALOG);
    if (url.startsWith('/api/settings/harness-policy')) return ok({ decisions: DECISIONS });
    if (url === '/api/settings') {
      return ok({ models: { default_conversation_model: 'claude-opus-5-5', provider_harnesses: {}, provider_default_harnesses: { anthropic: 'claude-code', google: 'antigravity' } } });
    }
    if (url === '/api/registered-projects') return ok([{ key: 'demo', name: 'Demo', path: '/home/me/demo' }]);
    if (url.startsWith('/api/effort/default')) return ok({ effort: 'high', source: 'default', requested: 'high', clamped: false });
    if (url.startsWith('/api/skills/overrides')) return ok({ skills: [], packs: [] });
    return { ok: false, status: 404, json: async () => ({}) };
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  invalidateAvailableModelsCache();
});

it('a picked Gemini model shows Antigravity, disables every other harness and sends antigravity', async () => {
  act(() => openNewConversationDialog());
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NewConversationDialogHost /></QueryClientProvider>);
  const dialog = await screen.findByRole('dialog');

  fireEvent.click(await within(dialog).findByRole('button', { name: /^Model/ }));
  fireEvent.click(await within(dialog).findByRole('button', { name: /Gemini 4 Argon — Antigravity/ }));

  const harness = within(dialog).getByRole('button', { name: /^Harness/ });
  expect(harness).toHaveTextContent('Antigravity');
  fireEvent.click(harness);
  for (const { id, label } of HARNESS_OPTIONS.filter((option) => option.id !== 'antigravity')) {
    expect(within(dialog).getAllByTitle(REASON).some((option) => option.textContent?.includes(label)), id).toBe(true);
  }
  const blocked = within(dialog).getAllByTitle(REASON);
  expect(blocked).toHaveLength(HARNESS_OPTIONS.length - 1);
  for (const option of blocked) expect(option).toBeDisabled();

  fireEvent.click(within(dialog).getByRole('button', { name: 'Create conversation' }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({ model: 'gemini-4-argon', harness: 'antigravity' });
});
