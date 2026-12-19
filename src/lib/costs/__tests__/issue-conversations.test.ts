import { beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase, type SqliteDatabase } from '../../database/driver.js';

let db: SqliteDatabase;
vi.mock('../../overdeck/infra.js', () => ({ getOverdeckDatabase: () => db }));

import { listIssueCostConversations } from '../issue-conversations.js';

describe('listIssueCostConversations (PAN-6829)', () => {
  beforeEach(() => {
    db = openDatabase(':memory:');
    db.exec('CREATE TABLE cost_events (issue_id TEXT, agent_id TEXT)');
    const insert = db.prepare('INSERT INTO cost_events VALUES (?, ?)');
    insert.run('PAN-1', 'conv-20261219-9034');
    insert.run('pan-1', 'conv-20261219-9034');
    insert.run('PAN-1', 'agent-pan-1');
    insert.run('PAN-1', null);
    insert.run('PAN-1', 'conv-flywheel');
    insert.run('PAN-11', 'conv-20261219-aaaa');
  });

  it('names each conversation once, in any letter case, without agents, the Flywheel or other issues', () => {
    expect(listIssueCostConversations('pan-1')).toEqual(['conv-20261219-9034']);
    expect(listIssueCostConversations('PAN-2')).toEqual([]);
  });
});
