import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { listScopeTreeRows } from '../conversation-tree-rows.js';
import { createConversation, recordConversationHandoff, setClearedToConvId } from '../conversations.js';

let fixture: OverdeckTestDb;
beforeEach(() => { fixture = setupOverdeckTestDb(); });
afterEach(() => { teardownOverdeckTestDb(fixture); });

function seed(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: fixture.home, ...extra });
}
function uuid(name: string): string {
  return fixture.raw().prepare('SELECT id FROM conversations WHERE name = ?').get<{ id: string }>(name)!.id;
}
function byName(name: string) {
  return listScopeTreeRows().find((row) => row.name === name);
}

describe('listScopeTreeRows', () => {
  it('returns an archived row with an ISO archivedAt', () => {
    seed('old');
    fixture.raw().prepare('UPDATE conversations SET archived_at = ? WHERE name = ?').run(Date.UTC(2026, 11, 20), 'old');

    const row = byName('old');
    expect(row?.archivedAt).toBe('2026-12-20T00:00:00.000Z');
    expect(row?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(row?.uuid).toBe(uuid('old'));
  });

  it('leaves out Session Vault browse rows', () => {
    seed('kept');
    seed('browse-copy');
    fixture.raw().prepare(`UPDATE conversations SET origin = 'vault' WHERE name = ?`).run('browse-copy');

    const names = listScopeTreeRows().map((row) => row.name);
    expect(names).toContain('kept');
    expect(names).not.toContain('browse-copy');
  });

  it('maps the /clear and handoff pointers to the target rows ids', () => {
    seed('P');
    seed('H', { parentName: 'P' });
    const c = seed('C');
    setClearedToConvId('H', c.id);
    recordConversationHandoff('P', 'H', '/handoffs/doc.md');

    expect(byName('H')?.clearedToUuid).toBe(uuid('C'));
    expect(byName('P')?.handoffTargetUuid).toBe(uuid('H'));
    expect(byName('H')?.parentUuid).toBe(uuid('P'));
  });

  it('reads the critic link and parent link of a critic lane', () => {
    seed('P');
    seed('K', { parentName: 'P', lane: { run: 'run-1', key: 'critic-1', role: 'critic', criticOfName: 'P' } });

    const k = byName('K');
    expect(k?.criticOfUuid).toBe(uuid('P'));
    expect(k?.parentUuid).toBe(uuid('P'));
    expect(k?.laneKey).toBe('critic-1');
    expect(k?.laneRole).toBe('critic');
  });
});
