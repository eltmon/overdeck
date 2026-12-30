import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// OVERDECK_HOME is captured when infra.js loads, so set it before the first
// dynamic import of the overdeck modules.
const TEST_HOME = join(tmpdir(), `title-search-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

const { getOverdeckDatabase, closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { titleMatchesQuery, searchConversationTitles } = await import('../conversation-title-search.js');

function setTitleAndArchive(name: string, title: string, archivedAtMs: number | null): void {
  getOverdeckDatabase()
    .prepare('UPDATE conversations SET title = ?, archived_at = ? WHERE name = ?')
    .run(title, archivedAtMs, name);
}

beforeAll(() => {
  createConversation({ name: 'portfolio-convo', tmuxSession: 'conv-portfolio-convo', cwd: TEST_HOME });
  setTitleAndArchive('portfolio-convo', 'Personal portfolio deployment to GitHub', null);

  createConversation({ name: 'archived-convo', tmuxSession: 'conv-archived-convo', cwd: TEST_HOME });
  setTitleAndArchive('archived-convo', 'Archived eltmon retrospective', Date.now());

  createConversation({ name: 'agent-abc123', tmuxSession: 'conv-agent-abc123', cwd: TEST_HOME });
  setTitleAndArchive('agent-abc123', 'eltmon subagent title', null);
  createConversation({ name: 'planning-abc123', tmuxSession: 'conv-planning-abc123', cwd: TEST_HOME });
  setTitleAndArchive('planning-abc123', 'eltmon planning title', null);
  createConversation({ name: 'specialist-abc123', tmuxSession: 'conv-specialist-abc123', cwd: TEST_HOME });
  setTitleAndArchive('specialist-abc123', 'eltmon specialist title', null);

  createConversation({ name: 'errors-convo', tmuxSession: 'conv-errors-convo', cwd: TEST_HOME });
  setTitleAndArchive('errors-convo', '500 errors dashboard', null);

  createConversation({ name: 'older-eltmon', tmuxSession: 'conv-older-eltmon', cwd: TEST_HOME });
  setTitleAndArchive('older-eltmon', 'eltmon-site redesign', null);
  getOverdeckDatabase()
    .prepare('UPDATE conversations SET last_attached_at = ? WHERE name = ?')
    .run(1000, 'older-eltmon');

  createConversation({ name: 'newer-eltmon', tmuxSession: 'conv-newer-eltmon', cwd: TEST_HOME });
  setTitleAndArchive('newer-eltmon', 'eltmon status page', null);
  getOverdeckDatabase()
    .prepare('UPDATE conversations SET last_attached_at = ? WHERE name = ?')
    .run(2000, 'newer-eltmon');
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('titleMatchesQuery', () => {
  it('matches when every term prefixes a title word', () => {
    expect(titleMatchesQuery('Personal portfolio deployment to GitHub', 'portfolio')).toBe(true);
    expect(titleMatchesQuery('Personal portfolio deployment to GitHub', 'Personal portfolio')).toBe(true);
    expect(titleMatchesQuery('Personal portfolio deployment to GitHub', 'deploy')).toBe(true);
    expect(titleMatchesQuery('Personal portfolio deployment to GitHub', 'personal site')).toBe(false);
    expect(titleMatchesQuery('eltmon-site redesign', 'eltmon')).toBe(true);
    expect(titleMatchesQuery('x', '')).toBe(false);
  });
});

describe('searchConversationTitles', () => {
  it('returns an archived titled conversation with archived: true', () => {
    const results = searchConversationTitles('retrospective');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ conversationId: 'archived-convo', archived: true });
  });

  it('excludes agent-, planning-, and specialist- rows', () => {
    const results = searchConversationTitles('eltmon');
    const ids = results.map((row) => row.conversationId);
    expect(ids).not.toContain('agent-abc123');
    expect(ids).not.toContain('planning-abc123');
    expect(ids).not.toContain('specialist-abc123');
  });

  it('does not let a literal `_` in the query act as a single-character SQL wildcard', () => {
    // Unescaped, LIKE '%50_%' would treat '_' as "any one character" and match
    // "500 errors" at the SQL layer; escaped, only a literal underscore matches.
    const results = searchConversationTitles('50_');
    expect(results.map((row) => row.conversationId)).not.toContain('errors-convo');
  });

  it('returns results newest activity first', () => {
    const results = searchConversationTitles('eltmon');
    const ids = results.map((row) => row.conversationId);
    expect(ids.indexOf('newer-eltmon')).toBeLessThan(ids.indexOf('older-eltmon'));
  });

  it('keeps an old archived conversation whose whole title is the query ahead of newer ones (PAN-2649)', () => {
    createConversation({ name: 'walrus-exact', tmuxSession: 'conv-walrus-exact', cwd: TEST_HOME, title: 'Walrus' });
    getOverdeckDatabase().prepare('UPDATE conversations SET created_at = 1000, archived_at = 2000 WHERE name = ?').run('walrus-exact');
    for (const name of ['walrus-a', 'walrus-b']) createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, title: `Notes on the ${name}` });
    const results = searchConversationTitles(' walrus ', 2);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ conversationId: 'walrus-exact', archived: true });
  });

  it('takes a title for the whole query whatever its spaces, punctuation and word lengths (PAN-2649)', () => {
    const query = 'quail quailhouse case';
    createConversation({ name: 'quail-exact', tmuxSession: 'conv-quail-exact', cwd: TEST_HOME, title: 'Quail  quailhouse: Case!' });
    getOverdeckDatabase().prepare('UPDATE conversations SET created_at = 1000 WHERE name = ?').run('quail-exact');
    getOverdeckDatabase().transaction(() => {
      for (let index = 0; index < 210; index += 1) createConversation({ name: `quail-${index}`, tmuxSession: `conv-quail-${index}`, cwd: TEST_HOME, title: `Quail quailhouse case notes ${index}` });
    })();
    expect(searchConversationTitles(query)).toHaveLength(50);
    expect(searchConversationTitles(query)[0]!.conversationId).toBe('quail-exact');
  });

  it('finds a conversation by a topic word not present in its transcript', () => {
    const results = searchConversationTitles('portfolio');
    expect(results.map((row) => row.conversationId)).toEqual(['portfolio-convo']);
  });

  it('returns who started a match and, for agent rows, the starter title (PAN-5849)', () => {
    createConversation({ name: 'zebra-op', tmuxSession: 'conv-zebra-op', cwd: TEST_HOME, title: 'zebra operator notes', startOrigin: { startedBy: 'operator' } });
    createConversation({
      name: 'zebra-ag',
      tmuxSession: 'conv-zebra-ag',
      cwd: TEST_HOME,
      title: 'zebra agent handoff',
      startOrigin: { startedBy: 'agent', callerName: 'portfolio-convo' },
    });
    const byName = new Map(searchConversationTitles('zebra').map((match) => [match.conversationId, match]));
    expect(byName.get('zebra-op')).toMatchObject({ startedBy: 'operator', startedFrom: null });
    expect(byName.get('zebra-ag')).toMatchObject({ startedBy: 'agent', startedFrom: 'Personal portfolio deployment to GitHub' });
  });
});
