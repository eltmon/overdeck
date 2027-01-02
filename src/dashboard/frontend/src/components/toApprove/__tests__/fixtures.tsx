import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { vi } from 'vitest';

import type { ToApproveDecided, ToApproveEntry, ToApproveFeed } from '../../../lib/toApprove';

export function entry(overrides: Partial<ToApproveEntry> = {}): ToApproveEntry {
  return {
    id: 'm-1', kind: 'message', service: 'google-chat', status: 'waiting', revision: 1, writerId: 'users/2', writerName: 'Mia', placeLabel: 'Launch room',
    text: 'Please fix the login page', quoted: null, thread: null, files: 0, repeats: 1, arrivedAt: '2026-12-29T09:00:00.000Z',
    target: {
      issueId: null, conversation: null, projectKey: 'web', projects: [], issueTitle: null, issueUrl: null, conversationTitle: null, projectName: 'Website',
      ended: false, model: 'claude-opus-5-6', plan: 'Claude Max',
    },
    answerFirst: false, answers: null, lastError: null, ...overrides,
  };
}

export function decided(overrides: Partial<ToApproveDecided> = {}): ToApproveDecided {
  return {
    id: 'm-0', kind: 'message', service: 'slack', status: 'sent', writerId: 'U2', writerName: 'Mia', placeLabel: '#dev', text: 'the first text',
    arrivedAt: '2026-12-29T08:00:00.000Z', endedAt: '2026-12-29T08:10:00.000Z', editedText: 'the edited text', reason: null, ...overrides,
  };
}

export const feedOf = (...entries: ToApproveEntry[]): ToApproveFeed => ({ entries, decided: [], othersCanWrite: true, noticeSeen: true });

/** An entry that counts, for `seconds` from now on (PAN-8246). */
export function counting(seconds = 30, overrides: Partial<ToApproveEntry> = {}): ToApproveEntry {
  return entry({ automatic: { rule: { id: 'p-1', seconds: 30 }, countdown: { endsAt: new Date(Date.now() + seconds * 1_000).toISOString(), seconds }, stopped: null }, ...overrides });
}
export const NO_RULE = { rule: null, countdown: null, stopped: null } as const;

/** What the machine changes about an entry that goes on waiting. */
function adjusted(entry: ToApproveEntry, verb: string, body: Record<string, unknown>): ToApproveEntry {
  const automatic = entry.automatic ?? NO_RULE;
  if (verb === 'answer-first') return { ...entry, answerFirst: body['answerFirst'] as boolean };
  if (verb === 'hold') return { ...entry, automatic: { ...automatic, countdown: null, stopped: 'owner' } };
  const seconds = body['seconds'] as number;
  return { ...entry, answerFirst: (body['answerFirst'] as boolean | undefined) ?? entry.answerFirst, automatic: { rule: { id: 'p-1', seconds }, countdown: { endsAt: new Date(Date.now() + seconds * 1_000).toISOString(), seconds }, stopped: null } };
}

/** A machine that answers with `state.feed` and records every decision; `answer` may refuse one. `files` are the bytes by path. */
export function machine(feed: ToApproveFeed, answer: (path: string, body: Record<string, unknown>) => Response | undefined = () => undefined, files: Record<string, string> = {}) {
  const state = { feed };
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/to-approve') return Response.json(state.feed);
    if (path.endsWith('/api/dashboard/session')) return Response.json({ csrfToken: 'csrf-1' });
    if (!path.startsWith('/api/to-approve/')) return Response.json({});
    if (path.includes('/files/')) return path in files ? new Response(files[path]) : Response.json({ error: 'There is no such file.' }, { status: 404 });
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push({ path, body });
    const refused = answer(path, body);
    if (refused) return refused;
    if (path.endsWith('/notice-seen')) state.feed = { ...state.feed, noticeSeen: true };
    else if ('asker' in body) state.feed = { ...state.feed, entries: state.feed.entries.map((entry) => (entry.work?.key === body['asker'] ? { ...entry, work: { ...entry.work!, on: body['mayStartWork'] as boolean } } : entry)) };
    else if (path.endsWith('/people')) state.feed = { ...state.feed, entries: state.feed.entries.map((entry) => ({ ...entry, automatic: NO_RULE })) };
    else if (/\/(automatic|hold|answer-first)$/.test(path)) {
      state.feed = { ...state.feed, entries: state.feed.entries.map((entry) => (path.includes(`/${entry.id}/`) ? adjusted(entry, path.split('/').at(-1)!, body) : entry)) };
    } else state.feed = { ...state.feed, entries: state.feed.entries.filter(({ id }) => !path.includes(`/${id}/`)) };
    return Response.json({ status: 'sent', nothingStarted: null });
  }));
  return { state, sent };
}

export function renderWithClient(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { client, ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>) };
}
