import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runDashboardDbJob, workerLane } from '../../../src/dashboard/server/services/dashboard-db-task.js';
import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../helpers/overdeck-test-db.js';

describe('reclassifyUnknownCostEvents DB job (PAN-6436)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  it('routes to the long worker lane', () => {
    expect(workerLane('reclassifyUnknownCostEvents')).toBe('long');
  });

  it('returns the reclassification result through the database job surface', async () => {
    const insert = odb.raw().prepare(
      `INSERT INTO cost_events (ts, issue_id, session_id, input, output, cache_read, cache_write, cost, request_id)
       VALUES (1, 'UNKNOWN', ?, 1, 1, 0, 0, 0.01, ?)`,
    );
    insert.run('nobody', 'job-1');
    insert.run('nobody', 'job-2');

    await expect(runDashboardDbJob<{ updated: number }>('reclassifyUnknownCostEvents')).resolves.toEqual({ updated: 2 });
    await expect(runDashboardDbJob<{ updated: number }>('reclassifyUnknownCostEvents')).resolves.toEqual({ updated: 0 });
  });
});
