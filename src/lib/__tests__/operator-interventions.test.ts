import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const eventMocks = vi.hoisted(() => ({ appendAsync: vi.fn(async () => {}) }));
vi.mock('../../dashboard/server/event-store.js', () => ({
  initEventStore: async () => ({ appendAsync: eventMocks.appendAsync }),
}));

import { recordInterventionFact } from '../cloister/delivery-facts.js';
import { appendOperatorInterventionEvent, operatorInterventionEvent } from '../operator-interventions.js';
import { createWorkspace, upsertProjectFromConfig } from '../workspaces/writer.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../tests/helpers/overdeck-test-db.js';

describe('operatorInterventionEvent', () => {
  it('builds an unsigned operator.intervention domain event', () => {
    expect(operatorInterventionEvent({
      issueId: 'PAN-1',
      kind: 'manual_edit',
      source: 'dashboard:context-layer-save',
      timestamp: '2026-05-25T12:00:00.000Z',
    })).toEqual({
      type: 'operator.intervention',
      timestamp: '2026-05-25T12:00:00.000Z',
      payload: {
        issueId: 'PAN-1',
        kind: 'manual_edit',
        source: 'dashboard:context-layer-save',
      },
    });
  });

  describe('workspaceId (PAN-1990 ac1)', () => {
    let odb: OverdeckTestDb;

    beforeEach(() => {
      odb = setupOverdeckTestDb();
    });

    afterEach(() => {
      teardownOverdeckTestDb(odb);
    });

    it('additively populates workspaceId when a workspace row exists for the issue', async () => {
      upsertProjectFromConfig('overdeck', { name: 'Overdeck', path: join(odb.home, 'overdeck') });
      const workspaceId = await createWorkspace({
        projectId: 'overdeck', kind: 'issue', name: 'feature-pan-1', path: join(odb.home, 'feature-pan-1'), issueId: 'PAN-1',
      });

      const event = operatorInterventionEvent({
        issueId: 'PAN-1',
        kind: 'manual_edit',
        source: 'dashboard:context-layer-save',
        timestamp: '2026-05-25T12:00:00.000Z',
      });

      expect((event.payload as { workspaceId?: string }).workspaceId).toBe(workspaceId);
    });

    it('omits workspaceId when no workspace row exists for the issue', () => {
      const event = operatorInterventionEvent({
        issueId: 'PAN-999-NO-WORKSPACE',
        kind: 'manual_edit',
        source: 'dashboard:context-layer-save',
        timestamp: '2026-05-25T12:00:00.000Z',
      });

      expect((event.payload as { workspaceId?: string }).workspaceId).toBeUndefined();
    });
  });

  describe('intervention delivery fact (PAN-6519)', () => {
    let odb: OverdeckTestDb;

    beforeEach(() => {
      odb = setupOverdeckTestDb();
      eventMocks.appendAsync.mockClear();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      teardownOverdeckTestDb(odb);
    });

    it('appends the event and records one intervention fact with the kind as actor', async () => {
      await appendOperatorInterventionEvent({ issueId: 'PAN-2', kind: 'pause', source: 'dashboard', timestamp: '2026-12-01T00:00:00.000Z' });

      expect(eventMocks.appendAsync).toHaveBeenCalledWith(expect.objectContaining({ type: 'operator.intervention' }));
      const facts = odb.raw().prepare("SELECT issue_id, actor, at FROM delivery_facts WHERE kind = 'intervention'").all();
      expect(facts).toEqual([{ issue_id: 'PAN-2', actor: 'pause', at: Date.parse('2026-12-01T00:00:00.000Z') }]);
    });

    it('records a fact for an event a route appended directly, once per event', () => {
      const event = operatorInterventionEvent({ issueId: 'PAN-3', kind: 'restart', source: 'dashboard', timestamp: '2026-12-02T00:00:00.000Z' });
      recordInterventionFact(event);
      recordInterventionFact(event);
      recordInterventionFact({ type: 'agent.started', timestamp: event.timestamp, payload: { issueId: 'PAN-3' } });
      const facts = odb.raw().prepare("SELECT issue_id, actor FROM delivery_facts WHERE kind = 'intervention'").all();
      expect(facts).toEqual([{ issue_id: 'PAN-3', actor: 'restart' }]);
    });

    it('resolves when the fact store fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      odb.raw().exec('DROP TABLE delivery_facts');

      await expect(appendOperatorInterventionEvent({ issueId: 'PAN-2', kind: 'pause', source: 'dashboard' })).resolves.toBeUndefined();
      expect(eventMocks.appendAsync).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('[delivery-facts] could not record intervention for PAN-2');
    });
  });
});
