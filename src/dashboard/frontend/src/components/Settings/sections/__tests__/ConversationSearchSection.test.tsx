import type { ComponentProps } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ConversationSearchStatus } from '../../../../hooks/useConversationSearchStatus';
import { requestSettingsSection } from '../../../../lib/settingsSection';
import { ConversationSearchSection } from '../ConversationSearchSection';

vi.mock('../../../../lib/settingsSection', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/settingsSection')>(),
  requestSettingsSection: vi.fn(),
}));

type Props = ComponentProps<typeof ConversationSearchSection>;
const WORKED = '2026-12-18T02:00:00.000Z';
const FAILED = '2026-12-18T12:00:00.000Z';

function show(status: Partial<ConversationSearchStatus>, props: Partial<Props> = {}): HTMLElement {
  const all: Props = {
    conversationSearch: { enabled: true, provider: 'openai' },
    conversationSearchEnabled: true,
    conversationSearchEstimate: null,
    conversationSearchModel: 'text-embedding-3-small',
    conversationSearchReindexPending: false,
    conversationSearchStatus: {
      enabled: true, available: true, dbPath: '/tmp/embeddings.db', chunkCount: 10, indexedFileCount: 2, lastIndexedAt: null,
      apiKeySource: { kind: 'settings' },
      health: { lastErrorAt: null, lastErrorReason: null, lastSuccessAt: WORKED, lastEmbedSuccessAt: WORKED },
      ...status,
    },
    convConfig: { embeddings: true, embeddingProvider: 'openai', embeddingModel: 'text-embedding-3-small', embeddingAutoOnDeep: false },
    convConfigDirty: false,
    convConfigError: null,
    convConfigLoading: false,
    convConfigSaving: false,
    embeddingTestResult: null,
    estimatingConversationSearch: false,
    hasOpenAiKey: true,
    loadConvConfig: vi.fn(),
    reindexConfirm: null,
    reindexConfirmBusy: false,
    reindexProgress: null,
    testingEmbedding: false,
    onCancelReindexConfirm: vi.fn(),
    onConfirmReindex: vi.fn(),
    onConversationSearchChange: vi.fn(),
    onConversationSearchReindex: vi.fn(),
    onConvConfigChange: vi.fn(),
    onEmbeddingModelChange: vi.fn(),
    onSaveConvConfig: vi.fn(),
    onTestEmbeddingConnection: vi.fn(),
    ...props,
  };
  const { container } = render(<ConversationSearchSection {...all} />);
  const card = container.querySelector<HTMLElement>('#conversation-search')!;
  // The Semantic embeddings block below the card is another feature and names its variable.
  expect(container).toHaveTextContent('OPENAI_API_KEY');
  expect(card.outerHTML).not.toMatch(/[A-Z]+_API_KEY/);
  return card;
}
const trouble = () => screen.queryByTestId('conversation-search-trouble');

describe('ConversationSearchSection', () => {
  it('offers search inside conversations without a key, not as a fault', () => {
    const card = show(
      { available: false, unavailableKind: 'no-key', unavailableReason: 'OpenAI API key not found.', chunkCount: 0, apiKeySource: undefined },
      { hasOpenAiKey: false },
    );
    expect(screen.getByText(/Overdeck can also search inside your conversations\. This needs an OpenAI key\./)).toHaveClass('text-muted-foreground');
    expect(trouble()).not.toBeInTheDocument();
    expect(card).not.toHaveTextContent('not found');
    fireEvent.click(screen.getByRole('button', { name: 'Add one in Providers' }));
    expect(requestSettingsSection).toHaveBeenCalledWith('provider-openai');
  });

  it.each([true, false])('names a key set outside Settings, which wins over one in Settings (%s)', (hasOpenAiKey) => {
    const card = show({ apiKeySource: { kind: 'env', envVar: 'OPENAI_API_KEY' } }, { hasOpenAiKey });
    expect(card).toHaveTextContent('✓ Using an OpenAI key set outside Settings');
    expect(card).not.toHaveTextContent('This needs an OpenAI key');
    expect(trouble()).not.toBeInTheDocument();
  });

  it('shows no fault while search works with the key from Providers', () => {
    expect(show({})).toHaveTextContent('✓ Using the OpenAI key from Providers');
    expect(trouble()).not.toBeInTheDocument();
  });

  it('shows no fault while search is off', () => {
    show({ enabled: false, available: false, unavailableReason: 'conversationSearch is disabled' });
    expect(trouble()).not.toBeInTheDocument();
  });

  it.each<[string, Partial<ConversationSearchStatus>, string]>([
    ['a key that never worked', { chunkCount: 0, health: { lastErrorAt: FAILED, lastErrorReason: 'invalid_api_key', lastSuccessAt: null, lastEmbedSuccessAt: null } }, 'OpenAI API key rejected'],
    ['a key without credit', { health: { lastErrorAt: FAILED, lastErrorReason: 'insufficient_quota', lastSuccessAt: WORKED, lastEmbedSuccessAt: WORKED } }, 'no credit left on the OpenAI API key'],
    ['a network error', { health: { lastErrorAt: FAILED, lastErrorReason: 'fetch failed: ECONNREFUSED', lastSuccessAt: WORKED, lastEmbedSuccessAt: WORKED } }, 'fetch failed: ECONNREFUSED'],
    ['another reason', { available: false, unavailableReason: 'database is locked' }, 'database is locked'],
  ])('shows %s', (_, status, text) => {
    show(status);
    expect(trouble()).toHaveTextContent(text);
    expect(trouble()).toHaveClass('text-destructive');
  });

  it.each([
    ['failed', 'Restart the dashboard or save the conversation-search settings to retry.'],
    ['restarting', 'New transcripts are not indexed until the watcher is back.'],
  ] as const)('shows a watcher that is %s, with the error (PAN-3915)', (state, text) => {
    show({ health: {
      lastErrorAt: null, lastErrorReason: null, lastSuccessAt: WORKED, lastEmbedSuccessAt: WORKED,
      watcher: { state, restarts: 5, lastErrorAt: FAILED, lastErrorReason: 'ENOSPC: raise fs.inotify.max_user_watches', nextRestartAt: null },
    } });
    expect(trouble()).toHaveTextContent('raise fs.inotify.max_user_watches');
    expect(trouble()).toHaveTextContent(text);
  });

  it('lists each harness with its folders and how much of it is indexed (PAN-2649)', () => {
    show({ harnesses: [
      { harness: 'claude-code', name: 'Claude Code', folders: ['~/.claude/projects'], state: '1,150 of 1,150 indexed', missing: false },
      { harness: 'pi', name: 'Pi', folders: ['~/.pi/agent/sessions', '~/.overdeck/agents/<agent>/sessions'], state: "folder can't be read", missing: true },
    ] });
    const rows = within(screen.getByRole('list', { name: 'Harnesses searched' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Claude Code');
    expect(rows[0]).toHaveTextContent('1,150 of 1,150 indexed');
    expect(rows[0]).toHaveTextContent('~/.claude/projects');
    expect(rows[1]).toHaveTextContent("folder can't be read");
    expect(rows[1]).toHaveTextContent('~/.pi/agent/sessions, ~/.overdeck/agents/<agent>/sessions');
  });

  it('says what is sent to the embedding provider, also when an older server sends no list (PAN-2649)', () => {
    show({});
    expect(screen.getByText(/sends the messages and answers of every harness to the embedding provider/)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Harnesses searched' })).not.toBeInTheDocument();
  });
});
