import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ConversationSearchSection } from '../ConversationSearchSection';

const harnesses = [
  { harness: 'claude-code', name: 'Claude Code', folders: ['~/.claude/projects'], state: '1,150 of 1,150 indexed', missing: false },
  { harness: 'pi', name: 'Pi', folders: ['~/.pi/agent/sessions', '~/.overdeck/agents/<agent>/sessions'], state: "folder can't be read", missing: true },
];

function renderSection(status: { harnesses?: typeof harnesses }) {
  render(
    <ConversationSearchSection
      conversationSearch={{ provider: 'openai' }}
      conversationSearchEnabled
      conversationSearchEstimate={null}
      conversationSearchModel="text-embedding-3-small"
      conversationSearchReindexPending={false}
      conversationSearchStatus={{ enabled: true, available: true, dbPath: '/x', chunkCount: 1, indexedFileCount: 1, lastIndexedAt: null, ...status }}
      convConfig={null}
      convConfigDirty={false}
      convConfigError={null}
      convConfigLoading={false}
      convConfigSaving={false}
      embeddingTestResult={null}
      estimatingConversationSearch={false}
      hasOpenAiKey
      loadConvConfig={vi.fn()}
      reindexConfirm={null}
      reindexConfirmBusy={false}
      reindexProgress={null}
      testingEmbedding={false}
      onCancelReindexConfirm={vi.fn()}
      onConfirmReindex={vi.fn()}
      onConversationSearchChange={vi.fn()}
      onConversationSearchReindex={vi.fn()}
      onConvConfigChange={vi.fn()}
      onEmbeddingModelChange={vi.fn()}
      onSaveConvConfig={vi.fn()}
      onTestEmbeddingConnection={vi.fn()}
    />,
  );
}

describe('ConversationSearchSection (PAN-2649)', () => {
  it('lists each harness with its folders and how much of it is indexed', () => {
    renderSection({ harnesses });
    const rows = within(screen.getByRole('list', { name: 'Harnesses searched' })).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Claude Code');
    expect(rows[0]).toHaveTextContent('1,150 of 1,150 indexed');
    expect(rows[0]).toHaveTextContent('~/.claude/projects');
    expect(rows[1]).toHaveTextContent("folder can't be read");
    expect(rows[1]).toHaveTextContent('~/.pi/agent/sessions, ~/.overdeck/agents/<agent>/sessions');
  });

  it('says what is sent to the embedding provider, also when an older server sends no list', () => {
    renderSection({});
    expect(screen.getByText(/sends the messages and answers of every harness to the embedding provider/)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Harnesses searched' })).not.toBeInTheDocument();
  });
});
