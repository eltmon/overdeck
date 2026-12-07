/**
 * PAN-6230 FR-3: a palette conversation hit keeps `projectKey` as the dashboard
 * deck key (`name ?? key`), which the palette routes by, and adds
 * `projectRegistrationKey`, the projects.yaml map key, for MCP results.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/projects.js', () => ({
  listProjectsSync: vi.fn(() => []),
}));
vi.mock('../../../../lib/memory/fts-db.js', () => ({
  runMemoryFtsStatement: vi.fn(async () => []),
}));
vi.mock('../../../../lib/overdeck/conversation-batch-lookup.js', () => ({
  resolveConversationsByClaudeSessionIds: vi.fn(() => new Map()),
}));
vi.mock('../../../../lib/overdeck/conversation-title-search.js', () => ({
  searchConversationTitles: vi.fn(() => []),
}));
vi.mock('../../../../lib/config-yaml.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../lib/config-yaml.js')>('../../../../lib/config-yaml.js');
  return { ...actual, getConversationSearchConfig: vi.fn() };
});

import { getConversationSearchConfig } from '../../../../lib/config-yaml.js';
import { searchConversationTitles } from '../../../../lib/overdeck/conversation-title-search.js';
import { listProjectsSync } from '../../../../lib/projects.js';
import { runPaletteSearch } from '../palette.js';

afterEach(() => {
  vi.mocked(listProjectsSync).mockReturnValue([]);
});

function titleMatch(over: { projectKey: string | null; cwd: string }) {
  return {
    conversationId: 'title-only-conv',
    title: 'Release notes grouping',
    archived: false,
    sessionId: null,
    lastActivityAt: '2026-12-06T00:00:00.000Z',
    ...over,
  };
}

describe('palette conversation hits carry the registration key (PAN-6230 FR-3)', () => {
  it('sets projectKey to the display name and projectRegistrationKey to the YAML key', async () => {
    vi.mocked(getConversationSearchConfig).mockReturnValue({
      enabled: false, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath: '/nonexistent/embeddings.db',
    });
    vi.mocked(listProjectsSync).mockReturnValue([{
      key: 'od-registry',
      config: { name: 'overdeck', path: '/home/u/Projects/overdeck' },
    } as ReturnType<typeof listProjectsSync>[number]]);

    vi.mocked(searchConversationTitles).mockReturnValue([titleMatch({ projectKey: null, cwd: '/home/u/Projects/overdeck/workspaces/feature-x' })]);
    const byCwd = await runPaletteSearch('release', 5);
    expect(byCwd.conversations[0]).toMatchObject({ projectKey: 'overdeck', projectRegistrationKey: 'od-registry' });

    vi.mocked(searchConversationTitles).mockReturnValue([titleMatch({ projectKey: 'od-registry', cwd: '/elsewhere' })]);
    const byExplicitKey = await runPaletteSearch('release', 5);
    expect(byExplicitKey.conversations[0]).toMatchObject({ projectKey: 'overdeck', projectRegistrationKey: 'od-registry' });
  });

  it('leaves both null for a conversation under no registered project', async () => {
    vi.mocked(getConversationSearchConfig).mockReturnValue({
      enabled: false, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath: '/nonexistent/embeddings.db',
    });
    vi.mocked(searchConversationTitles).mockReturnValue([titleMatch({ projectKey: null, cwd: '/tmp/scratch' })]);
    const result = await runPaletteSearch('release', 5);
    expect(result.conversations[0]).toMatchObject({ projectKey: null, projectRegistrationKey: null });
  });
});
