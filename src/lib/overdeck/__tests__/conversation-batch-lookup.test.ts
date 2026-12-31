import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// OVERDECK_HOME is captured when infra.js loads, so set it before the first
// dynamic import of the overdeck modules.
const TEST_HOME = join(tmpdir(), `batch-lookup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
process.env.OVERDECK_HOME = TEST_HOME;

const { getOverdeckDatabase, closeOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { resolveConversationsByClaudeSessionIds, listConversationLocators, isConversationLocatorOwned } = await import('../conversation-batch-lookup.js');
const { defaultForkAdoptionDeps } = await import('../conversation-fork-adoption.js');

beforeAll(() => {
  createConversation({
    name: 'conv-a',
    tmuxSession: 'conv-conv-a',
    cwd: TEST_HOME,
    claudeSessionId: 'session-a',
    projectKey: 'proj-key',
    title: 'Title A',
  });
  createConversation({
    name: 'conv-b',
    tmuxSession: 'conv-conv-b',
    cwd: TEST_HOME,
    claudeSessionId: 'session-b',
  });
  getOverdeckDatabase()
    .prepare('UPDATE conversations SET archived_at = ? WHERE name = ?')
    .run(Date.now(), 'conv-b');
});

afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  delete process.env.OVERDECK_HOME;
});

describe('resolveConversationsByClaudeSessionIds', () => {
  it('returns an empty map for an empty input without querying', () => {
    expect(resolveConversationsByClaudeSessionIds([])).toEqual(new Map());
  });

  it('resolves multiple session ids in one call', () => {
    const results = resolveConversationsByClaudeSessionIds(['session-a', 'session-b', 'session-missing']);
    expect(results.get('session-a')).toEqual({ name: 'conv-a', projectKey: 'proj-key', cwd: TEST_HOME, harness: null, model: null, title: 'Title A', archived: false, startedBy: 'unknown', startedFrom: null });
    expect(results.get('session-b')).toEqual({ name: 'conv-b', projectKey: null, cwd: TEST_HOME, harness: null, model: null, title: null, archived: true, startedBy: 'unknown', startedFrom: null });
    expect(results.has('session-missing')).toBe(false);
  });

  it('returns who started each row and, for agent rows, the starter title (PAN-5849)', () => {
    createConversation({ name: 'op-1', tmuxSession: 'conv-op-1', cwd: TEST_HOME, claudeSessionId: 'session-op', parentName: 'conv-a', startOrigin: { startedBy: 'operator' } });
    createConversation({ name: 'ag-1', tmuxSession: 'conv-ag-1', cwd: TEST_HOME, claudeSessionId: 'session-ag', startOrigin: { startedBy: 'agent', callerName: 'conv-a' } });
    createConversation({ name: 'agent-pan-9', tmuxSession: 'agent-pan-9', cwd: TEST_HOME, claudeSessionId: 'session-pipe' });
    createConversation({ name: 'null-1', tmuxSession: 'conv-null-1', cwd: TEST_HOME, claudeSessionId: 'session-null' });
    getOverdeckDatabase().prepare('UPDATE conversations SET started_by = NULL WHERE name = ?').run('null-1');
    const results = resolveConversationsByClaudeSessionIds(['session-op', 'session-ag', 'session-pipe', 'session-null']);
    expect(results.get('session-op')).toMatchObject({ startedBy: 'operator', startedFrom: null });
    expect(results.get('session-ag')).toMatchObject({ startedBy: 'agent', startedFrom: 'Title A' });
    expect(results.get('session-pipe')).toMatchObject({ startedBy: 'pipeline', startedFrom: null });
    expect(results.get('session-null')).toMatchObject({ startedBy: 'unknown', startedFrom: null });
  });

  it('dedupes repeated session ids', () => {
    const results = resolveConversationsByClaudeSessionIds(['session-a', 'session-a']);
    expect(results.size).toBe(1);
  });
});

describe('listConversationLocators', () => {
  it('returns a set containing every owned locator and not an unowned one', () => {
    const locators = listConversationLocators();
    expect(locators.has('session-a')).toBe(true);
    expect(locators.has('session-b')).toBe(true);
    expect(locators.has('session-missing')).toBe(false);
  });
});

describe('isConversationLocatorOwned', () => {
  it('returns true for an owned locator and false for an unknown one', () => {
    expect(isConversationLocatorOwned('session-a')).toBe(true);
    expect(isConversationLocatorOwned('session-missing')).toBe(false);
  });
});

describe('defaultForkAdoptionDeps.isLocatorOwned', () => {
  it('returns true for an owned locator and false for an unknown one against a real test DB', () => {
    expect(defaultForkAdoptionDeps.isLocatorOwned('session-a')).toBe(true);
    expect(defaultForkAdoptionDeps.isLocatorOwned('session-missing')).toBe(false);
  });
});
