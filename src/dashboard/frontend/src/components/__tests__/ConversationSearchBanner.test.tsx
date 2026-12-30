import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationSearchBanner } from '../ConversationSearchBanner';
import {
  useConversationSearchStatus,
  type ConversationSearchHealthState,
  type ConversationSearchStatus,
} from '../../hooks/useConversationSearchStatus';
import { requestSettingsSection } from '../../lib/settingsSection';

vi.mock('../../hooks/useConversationSearchStatus', () => ({ useConversationSearchStatus: vi.fn() }));
vi.mock('../../lib/settingsSection', () => ({ requestSettingsSection: vi.fn() }));

const EXPIRED = 'Your API key has expired. Create a new API key to continue.';
const REJECTED = 'Incorrect API key provided: sk-proj-****abcd';
const NO_CREDIT = 'You exceeded your current quota, please check your plan and billing details.';
const RATE_LIMIT = 'Rate limit reached for requests. Add a payment method at https://platform.openai.com/account/billing.';

function answer(overrides: Partial<ConversationSearchStatus> | undefined): void {
  const data: ConversationSearchStatus | undefined = overrides && {
    enabled: true,
    available: true,
    dbPath: '/tmp/embeddings.db',
    chunkCount: 10,
    indexedFileCount: 2,
    lastIndexedAt: null,
    apiKeySource: { kind: 'settings' },
    health: { lastErrorAt: null, lastErrorReason: null, lastSuccessAt: null, lastEmbedSuccessAt: null },
    ...overrides,
  };
  vi.mocked(useConversationSearchStatus).mockReturnValue({ data } as ReturnType<typeof useConversationSearchStatus>);
}

const failed = (
  lastErrorReason: string,
  lastErrorAt = '2026-12-18T12:00:00.000Z',
  lastSuccessAt: string | null = null,
  lastEmbedSuccessAt = lastSuccessAt,
): { health: ConversationSearchHealthState } => ({ health: { lastErrorAt, lastErrorReason, lastSuccessAt, lastEmbedSuccessAt } });

const strip = () => screen.queryByTestId('conversation-search-banner');
const dismiss = () => fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

beforeEach(() => {
  localStorage.clear();
  vi.mocked(requestSettingsSection).mockClear();
});

describe('ConversationSearchBanner', () => {
  const watcher = (state: 'restarting' | 'failed') => ({
    health: {
      lastErrorAt: null, lastErrorReason: null, lastSuccessAt: '2026-12-18T12:00:00.000Z', lastEmbedSuccessAt: '2026-12-18T12:00:00.000Z',
      watcher: { state, restarts: 5, lastErrorAt: '2026-12-18T12:05:00.000Z', lastErrorReason: 'ENOSPC', nextRestartAt: null },
    },
  });
  it.each<[string, Partial<ConversationSearchStatus> | undefined]>([
    ['the status loads', undefined],
    ['search works', {}],
    ['search is off', { enabled: false, ...failed(EXPIRED) }],
    ['no key is set', { available: false, unavailableKind: 'no-key', unavailableReason: 'OpenAI API key not found.', chunkCount: 0, apiKeySource: undefined }],
    ['the provider is unavailable', { available: false, unavailableReason: 'embedding provider misconfigured' }],
    ['the key never worked', { chunkCount: 0, ...failed(REJECTED) }],
    ['the key never worked and an indexing run had nothing to embed', { chunkCount: 0, ...failed(REJECTED, '2026-12-18T12:00:00.000Z', '2026-12-18T02:00:00.000Z', null) }],
    ['the network fails', failed('fetch failed: ECONNREFUSED')],
    ['OpenAI limits the rate', failed(RATE_LIMIT)],
    ['the watcher restarts', watcher('restarting')],
    ['the watcher stopped', watcher('failed')],
    ['a success is newer than the failure', failed(EXPIRED, '2026-12-18T02:00:00.000Z', '2026-12-18T12:00:00.000Z')],
  ])('shows nothing while %s', (_, status) => {
    answer(status);
    expect(render(<ConversationSearchBanner />).container).toBeEmptyDOMElement();
  });

  it.each([
    [EXPIRED, 'Conversation search: OpenAI API key expired'],
    [REJECTED, 'Conversation search: OpenAI API key rejected'],
  ])('offers to replace a key from Settings: %s', (reason, title) => {
    answer(failed(reason));
    const onOpenSettings = vi.fn();
    render(<ConversationSearchBanner onOpenSettings={onOpenSettings} />);

    expect(screen.getByText(title)).toBeInTheDocument();
    expect(strip()).toHaveTextContent("Overdeck can't search inside conversations until you replace the key.");
    expect(strip()!.querySelector('p')).toHaveAttribute('title', expect.stringContaining(reason));
    fireEvent.click(screen.getByRole('button', { name: 'Replace OpenAI key' }));
    expect(requestSettingsSection).toHaveBeenCalledWith('provider-openai');
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it.each([EXPIRED, REJECTED])('explains a key from the environment without naming the variable: %s', (reason) => {
    answer({ apiKeySource: { kind: 'env', envVar: 'OPENAI_API_KEY' }, ...failed(reason) });
    render(<ConversationSearchBanner />);

    expect(strip()).toHaveTextContent("The key was set outside Overdeck's settings.");
    expect(strip()!.outerHTML).not.toContain('OPENAI_API_KEY');
    expect(screen.getByRole('link', { name: 'How to change it' }))
      .toHaveAttribute('href', 'https://overdeck.ai/features/conversations#when-search-is-not-working');
    expect(screen.queryByRole('button', { name: 'Replace OpenAI key' })).not.toBeInTheDocument();
  });

  it.each([{ kind: 'settings' } as const, { kind: 'env', envVar: 'OPENAI_API_KEY' } as const])('links to billing without credit, key from $kind', (apiKeySource) => {
    answer({ apiKeySource, ...failed(NO_CREDIT) });
    render(<ConversationSearchBanner />);

    expect(screen.getByText('Conversation search: no credit left on the OpenAI API key')).toBeInTheDocument();
    expect(strip()).toHaveTextContent("Overdeck can't search inside conversations until the OpenAI account has credit.");
    expect(strip()!.outerHTML).not.toContain('OPENAI_API_KEY');
    expect(screen.getByRole('link', { name: 'OpenAI billing' }))
      .toHaveAttribute('href', 'https://platform.openai.com/settings/organization/billing/');
  });

  it('knows from the last embedding that the key worked, before anything is indexed', () => {
    answer({ chunkCount: 0, ...failed(EXPIRED, '2026-12-18T12:00:00.000Z', '2026-12-18T02:00:00.000Z') });
    render(<ConversationSearchBanner />);
    expect(strip()).toBeInTheDocument();
  });

  it('stays away after Dismiss, over a newer failure of the same kind and a remount', () => {
    answer(failed(EXPIRED));
    const first = render(<ConversationSearchBanner />);
    dismiss();
    expect(strip()).not.toBeInTheDocument();

    answer(failed(EXPIRED, '2026-12-19T12:00:00.000Z'));
    first.rerender(<ConversationSearchBanner />);
    expect(strip()).not.toBeInTheDocument();
    first.unmount();
    render(<ConversationSearchBanner />);
    expect(strip()).not.toBeInTheDocument();
  });

  it('stays away after Dismiss when an indexing run had nothing to embed', () => {
    answer(failed(EXPIRED));
    const { rerender } = render(<ConversationSearchBanner />);
    dismiss();
    answer(failed(EXPIRED, '2026-12-18T12:00:00.000Z', '2026-12-19T12:00:00.000Z', null));
    rerender(<ConversationSearchBanner />);
    answer(failed(EXPIRED, '2026-12-20T12:00:00.000Z', '2026-12-19T12:00:00.000Z', null));
    rerender(<ConversationSearchBanner />);
    expect(strip()).not.toBeInTheDocument();
  });

  it.each<[string, Partial<ConversationSearchStatus>]>([
    ['another failure', failed(NO_CREDIT)],
    ['a key from another place', { apiKeySource: { kind: 'env', envVar: 'OPENAI_API_KEY' }, ...failed(EXPIRED) }],
  ])('shows %s after Dismiss', (_, next) => {
    answer(failed(EXPIRED));
    const { rerender } = render(<ConversationSearchBanner />);
    dismiss();
    answer(next);
    rerender(<ConversationSearchBanner />);
    expect(strip()).toBeInTheDocument();
  });

  it('comes back when search worked again and then failed', () => {
    answer(failed(EXPIRED));
    const { rerender, unmount } = render(<ConversationSearchBanner />);
    dismiss();
    answer(failed(EXPIRED, '2026-12-18T12:00:00.000Z', '2026-12-19T12:00:00.000Z'));
    rerender(<ConversationSearchBanner />);
    expect(strip()).not.toBeInTheDocument();

    answer(failed(EXPIRED, '2026-12-20T12:00:00.000Z', '2026-12-19T12:00:00.000Z'));
    rerender(<ConversationSearchBanner />);
    expect(strip()).toBeInTheDocument();
    unmount();
    render(<ConversationSearchBanner />);
    expect(strip()).toBeInTheDocument();
  });

  it('can be put away without browser storage', () => {
    const denied = () => { throw new Error('denied'); };
    const spies = (['getItem', 'setItem', 'removeItem'] as const).map((name) => vi.spyOn(Storage.prototype, name).mockImplementation(denied));
    answer(failed(EXPIRED));
    render(<ConversationSearchBanner />);
    dismiss();
    expect(strip()).not.toBeInTheDocument();
    for (const spy of spies) spy.mockRestore();
  });
});
