/** PAN-6363 WI-1: the `bot_tasks` / `bot_task_files` door. */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NewBotTask } from '../bot-task-records.js';

let testHome: string;
let originalHome: string | undefined;

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-6363-records-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const HOUR = 3_600_000;
const CLIENT_A = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT_B = 'odc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function task(overrides: Partial<NewBotTask> = {}): NewBotTask {
  return {
    id: 'bt_0000000000000001',
    botClientId: CLIENT_A,
    botName: 'Grok Bot',
    senderKind: 'conversation',
    senderId: 'conv-video',
    senderLabel: 'conv-video',
    text: 'Post the video and report the links.',
    createdAtMs: T0,
    expiresAtMs: T0 + 168 * HOUR,
    deliveryState: 'pending',
    ...overrides,
  };
}

const FILES = [
  { index: 0, name: 'video.mp4', bytes: 1_000 },
  { index: 1, name: 'thumb.png', bytes: 24 },
];

async function door() {
  return import('../bot-task-records.js');
}

describe('bot task records (PAN-6363)', () => {
  it('round-trips a task and its files', async () => {
    const records = await door();
    records.insertBotTask(task(), FILES);

    expect(records.getBotTask('bt_0000000000000001')).toEqual({
      ...task(),
      status: 'queued',
      claimedAtMs: null,
      reportedAtMs: null,
      reportText: null,
      reportLinks: null,
      reportReason: null,
      deliveryError: null,
      deliveryAttemptAtMs: null,
      files: [
        { taskId: 'bt_0000000000000001', index: 0, name: 'video.mp4', bytes: 1_000 },
        { taskId: 'bt_0000000000000001', index: 1, name: 'thumb.png', bytes: 24 },
      ],
    });
    expect(records.getBotTask('bt_missing')).toBeNull();
  });

  it('lists the inbox of one client: its live, unexpired tasks only, oldest first', async () => {
    const records = await door();
    records.insertBotTask(task({ id: 'bt_a_late', createdAtMs: T0 + 2 }), []);
    records.insertBotTask(task({ id: 'bt_a_early', createdAtMs: T0 + 1 }), []);
    records.insertBotTask(task({ id: 'bt_b', botClientId: CLIENT_B }), []);
    records.insertBotTask(task({ id: 'bt_a_due', expiresAtMs: T0 + HOUR }), []);
    records.insertBotTask(task({ id: 'bt_a_done', createdAtMs: T0 + 3 }), []);
    records.reportBotTask('bt_a_done', CLIENT_A, T0 + 10, { status: 'done', text: 'ok', links: [] });

    expect(records.listInbox(CLIENT_A, T0 + 2 * HOUR).map((row) => row.id)).toEqual(['bt_a_early', 'bt_a_late']);
    expect(records.listInbox(CLIENT_B, T0 + 2 * HOUR).map((row) => row.id)).toEqual(['bt_b']);
  });

  it('lists tasks newest first under a filter and a limit', async () => {
    const records = await door();
    records.insertBotTask(task({ id: 'bt_1', createdAtMs: T0 + 1 }), []);
    records.insertBotTask(task({ id: 'bt_2', createdAtMs: T0 + 2, senderKind: 'agent', senderId: 'agent-pan-1' }), []);
    records.insertBotTask(task({ id: 'bt_3', createdAtMs: T0 + 3, botClientId: CLIENT_B }), []);

    expect(records.listBotTasks({ limit: 200 }).map((row) => row.id)).toEqual(['bt_3', 'bt_2', 'bt_1']);
    expect(records.listBotTasks({ limit: 2 }).map((row) => row.id)).toEqual(['bt_3', 'bt_2']);
    expect(records.listBotTasks({ botClientId: CLIENT_A, limit: 200 }).map((row) => row.id)).toEqual(['bt_2', 'bt_1']);
    expect(records.listBotTasks({ senderKind: 'agent', senderId: 'agent-pan-1', limit: 200 }).map((row) => row.id)).toEqual(['bt_2']);
    expect(records.listBotTasks({ status: 'claimed', limit: 200 })).toEqual([]);
  });

  it('refuses a claim by another client and leaves the task queued (ac1)', async () => {
    const records = await door();
    records.insertBotTask(task(), FILES);

    expect(records.claimBotTask('bt_0000000000000001', CLIENT_B, T0 + 1)).toBe('unknown');
    expect(records.getBotTask('bt_0000000000000001')).toMatchObject({ status: 'queued', claimedAtMs: null });
    expect(records.claimBotTask('bt_missing', CLIENT_A, T0 + 1)).toBe('unknown');
  });

  it('claims, re-claims for the same client, and answers ended once done (ac2)', async () => {
    const records = await door();
    records.insertBotTask(task(), FILES);

    expect(records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 1)).toBe('claimed');
    expect(records.getBotTask('bt_0000000000000001')).toMatchObject({ status: 'claimed', claimedAtMs: T0 + 1 });
    expect(records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 2)).toBe('reclaimed');
    expect(records.getBotTask('bt_0000000000000001')?.claimedAtMs).toBe(T0 + 1);
    expect(records.claimBotTask('bt_0000000000000001', CLIENT_B, T0 + 2)).toBe('unknown');

    expect(records.reportBotTask('bt_0000000000000001', CLIENT_A, T0 + 3, { status: 'done', text: 'Posted.', links: ['https://youtu.be/x'] })).toBe('reported');
    expect(records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 4)).toEqual({ ended: 'done' });
  });

  it('answers ended expired for a claim past the expiry the sweep has not marked yet', async () => {
    const records = await door();
    records.insertBotTask(task({ expiresAtMs: T0 + HOUR }), []);

    expect(records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + HOUR)).toEqual({ ended: 'expired' });
    expect(records.getBotTask('bt_0000000000000001')?.status).toBe('queued');
  });

  it('ends a task on report and clears every file link hash (ac3)', async () => {
    const records = await door();
    records.insertBotTask(task(), FILES);
    records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 1);
    expect(records.setFileTokenHashes('bt_0000000000000001', ['a'.repeat(64), 'b'.repeat(64)])).toBe(2);
    expect(records.findFileByTokenHash('a'.repeat(64))).toMatchObject({
      task: { id: 'bt_0000000000000001', status: 'claimed' },
      file: { index: 0, name: 'video.mp4', bytes: 1_000 },
    });

    expect(records.reportBotTask('bt_0000000000000001', CLIENT_A, T0 + 2, { status: 'done', text: 'Posted.', links: ['https://youtu.be/x'] })).toBe('reported');

    expect(records.findFileByTokenHash('a'.repeat(64))).toBeNull();
    expect(records.findFileByTokenHash('b'.repeat(64))).toBeNull();
    expect(records.getBotTask('bt_0000000000000001')).toMatchObject({
      status: 'done',
      reportedAtMs: T0 + 2,
      reportText: 'Posted.',
      reportLinks: ['https://youtu.be/x'],
      reportReason: null,
    });
    expect(records.reportBotTask('bt_0000000000000001', CLIENT_A, T0 + 3, { status: 'failed', reason: 'again' })).toEqual({ ended: 'done' });
  });

  it('a later claim replaces the link hash so the older link stops resolving', async () => {
    const records = await door();
    records.insertBotTask(task(), FILES.slice(0, 1));
    records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 1);
    records.setFileTokenHashes('bt_0000000000000001', ['a'.repeat(64)]);
    records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 2);
    records.setFileTokenHashes('bt_0000000000000001', ['c'.repeat(64)]);

    expect(records.findFileByTokenHash('a'.repeat(64))).toBeNull();
    expect(records.findFileByTokenHash('c'.repeat(64))?.file.index).toBe(0);
  });

  it('re-checks the D-7 limits inside the insert', async () => {
    const records = await door();
    const limits = { maxLiveForBot: 2, maxLiveBytes: 100 };
    expect(records.insertBotTask(task({ id: 'bt_1' }), [{ index: 0, name: 'a', bytes: 60 }], limits)).toBe('inserted');
    expect(records.insertBotTask(task({ id: 'bt_2' }), [{ index: 0, name: 'b', bytes: 41 }], limits)).toBe('storage-full');
    expect(records.insertBotTask(task({ id: 'bt_3' }), [{ index: 0, name: 'c', bytes: 40 }], limits)).toBe('inserted');
    expect(records.insertBotTask(task({ id: 'bt_4' }), [], limits)).toBe('inbox-full');
    expect(records.listBotTasks({ limit: 10 }).map((row) => row.id).sort()).toEqual(['bt_1', 'bt_3']);
    // The open-task count is per bot, and a task with no files adds no bytes.
    expect(records.insertBotTask(task({ id: 'bt_5', botClientId: CLIENT_B }), [], limits)).toBe('inserted');
  });

  it('lists expired tasks whose sender has not been told', async () => {
    const records = await door();
    records.insertBotTask(task({ id: 'bt_pending', expiresAtMs: T0 + HOUR }), []);
    records.insertBotTask(task({ id: 'bt_operator', expiresAtMs: T0 + HOUR, deliveryState: 'none' }), []);
    records.insertBotTask(task({ id: 'bt_live' }), []);
    records.expireDue(T0 + HOUR);
    expect(records.listPendingExpiryNotices().map((row) => row.id)).toEqual(['bt_pending']);
    records.setDelivery('bt_pending', 'delivered', null, T0 + HOUR);
    expect(records.listPendingExpiryNotices()).toEqual([]);
  });

  it('sets link hashes only on a claimed task', async () => {
    const records = await door();
    records.insertBotTask(task(), FILES.slice(0, 1));
    expect(records.setFileTokenHashes('bt_0000000000000001', ['e'.repeat(64)])).toBe(0);
    expect(records.findFileByTokenHash('e'.repeat(64))).toBeNull();
    records.claimBotTask('bt_0000000000000001', CLIENT_A, T0 + 1);
    records.reportBotTask('bt_0000000000000001', CLIENT_A, T0 + 2, { status: 'failed', reason: 'x' });
    expect(records.setFileTokenHashes('bt_0000000000000001', ['e'.repeat(64)])).toBe(0);
  });

  it('records a report without a claim with claimed_at equal to reported_at, and refuses another client', async () => {
    const records = await door();
    records.insertBotTask(task(), []);

    expect(records.reportBotTask('bt_0000000000000001', CLIENT_B, T0 + 5, { status: 'failed', reason: 'no' })).toBe('unknown');
    expect(records.reportBotTask('bt_0000000000000001', CLIENT_A, T0 + 5, { status: 'failed', reason: 'Upload refused.' })).toBe('reported');
    expect(records.getBotTask('bt_0000000000000001')).toMatchObject({
      status: 'failed',
      claimedAtMs: T0 + 5,
      reportedAtMs: T0 + 5,
      reportText: null,
      reportLinks: null,
      reportReason: 'Upload refused.',
    });
  });

  it('expires only due queued and claimed tasks and clears their link hashes (ac4)', async () => {
    const records = await door();
    records.insertBotTask(task({ id: 'bt_due_queued', expiresAtMs: T0 + HOUR }), []);
    records.insertBotTask(task({ id: 'bt_due_done', expiresAtMs: T0 + HOUR }), []);
    records.reportBotTask('bt_due_done', CLIENT_A, T0 + 1, { status: 'done', text: null, links: [] });
    records.insertBotTask(task({ id: 'bt_live', expiresAtMs: T0 + 10 * HOUR }), FILES.slice(0, 1));
    records.claimBotTask('bt_live', CLIENT_A, T0 + 1);
    records.setFileTokenHashes('bt_live', ['d'.repeat(64)]);

    const expired = records.expireDue(T0 + 2 * HOUR);

    expect(expired.map((row) => [row.id, row.status])).toEqual([['bt_due_queued', 'expired']]);
    expect(records.getBotTask('bt_due_queued')?.status).toBe('expired');
    expect(records.getBotTask('bt_due_done')?.status).toBe('done');
    expect(records.getBotTask('bt_live')?.status).toBe('claimed');
    expect(records.findFileByTokenHash('d'.repeat(64))?.task.id).toBe('bt_live');
    expect(records.expireDue(T0 + 2 * HOUR)).toEqual([]);

    const later = records.expireDue(T0 + 10 * HOUR);
    expect(later.map((row) => row.id)).toEqual(['bt_live']);
    expect(records.findFileByTokenHash('d'.repeat(64))).toBeNull();
  });

  it('expireDue answers without the write lock when nothing is due (PAN-7044)', async () => {
    const records = await door();
    records.insertBotTask(task(), []);
    const { getOverdeckDatabase } = await import('../infra.js');
    const transaction = vi.spyOn(getOverdeckDatabase(), 'transaction');
    try {
      expect(records.expireDue(T0)).toEqual([]);
      expect(transaction).not.toHaveBeenCalled();
      expect(records.expireDue(T0 + 168 * HOUR).map((expired) => expired.id)).toEqual(['bt_0000000000000001']);
      expect(transaction).toHaveBeenCalledOnce();
    } finally {
      transaction.mockRestore();
    }
  });

  it('inserts when another process writes between the limit check and the insert (PAN-7044)', async () => {
    const records = await door();
    records.getBotTask('bt_none'); // creates the tables before the competing connection opens
    const { getOverdeckDatabase } = await import('../infra.js');
    const { getOverdeckDatabasePath } = await import('../paths.js');
    const { openDatabase } = await import('../../database/driver.js');
    const db = getOverdeckDatabase();
    const other = openDatabase(getOverdeckDatabasePath());
    other.pragma('busy_timeout = 0');
    const compete = vi.fn(() => other.exec("INSERT INTO bot_task_files (task_id, idx, name, bytes) VALUES ('bt_other', 0, 'x', 1)"));
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('INSERT INTO bot_tasks')) expect(compete).toThrow(/locked/i);
      return prepare(sql);
    });
    try {
      expect(records.insertBotTask(task(), FILES, { maxLiveForBot: 5, maxLiveBytes: 10_000 })).toBe('inserted');
      expect(compete).toHaveBeenCalledOnce();
      compete(); // the writer is free again after the commit
      expect(records.getBotTask('bt_0000000000000001')?.files).toHaveLength(2);
    } finally {
      spy.mockRestore();
      other.close();
    }
  });

  it('sums snapshot bytes of queued and claimed tasks only (ac5)', async () => {
    const records = await door();
    expect(records.liveSnapshotBytes()).toBe(0);
    records.insertBotTask(task({ id: 'bt_queued' }), [{ index: 0, name: 'a', bytes: 100 }, { index: 1, name: 'b', bytes: 20 }]);
    records.insertBotTask(task({ id: 'bt_claimed' }), [{ index: 0, name: 'c', bytes: 3 }]);
    records.claimBotTask('bt_claimed', CLIENT_A, T0 + 1);
    records.insertBotTask(task({ id: 'bt_done' }), [{ index: 0, name: 'd', bytes: 4_000 }]);
    records.reportBotTask('bt_done', CLIENT_A, T0 + 1, { status: 'done', text: null, links: [] });
    records.insertBotTask(task({ id: 'bt_expired', expiresAtMs: T0 + HOUR }), [{ index: 0, name: 'e', bytes: 50_000 }]);
    records.expireDue(T0 + HOUR);

    expect(records.liveSnapshotBytes()).toBe(123);
  });

  it('counts a client’s live tasks', async () => {
    const records = await door();
    records.insertBotTask(task({ id: 'bt_1' }), []);
    records.insertBotTask(task({ id: 'bt_2' }), []);
    records.insertBotTask(task({ id: 'bt_3', botClientId: CLIENT_B }), []);
    records.reportBotTask('bt_2', CLIENT_A, T0 + 1, { status: 'failed', reason: 'x' });

    expect(records.countLiveForBot(CLIENT_A)).toBe(1);
    expect(records.countLiveForBot(CLIENT_B)).toBe(1);
  });

  it('records delivery state and lists held deliveries due a retry inside the window', async () => {
    const records = await door();
    const {
      BOT_TASK_HELD_RETRY_INTERVAL_MS: INTERVAL,
      BOT_TASK_HELD_RETRY_WINDOW_MS: WINDOW,
    } = records;
    records.insertBotTask(task({ id: 'bt_held' }), []);
    records.reportBotTask('bt_held', CLIENT_A, T0 + 1, { status: 'done', text: 'ok', links: [] });
    records.setDelivery('bt_held', 'held', null, T0 + 1);
    records.insertBotTask(task({ id: 'bt_delivered' }), []);
    records.setDelivery('bt_delivered', 'delivered', null, T0 + 1);

    expect(records.getBotTask('bt_held')).toMatchObject({ deliveryState: 'held', deliveryError: null, deliveryAttemptAtMs: T0 + 1 });
    expect(records.listHeldDeliveries(T0 + INTERVAL)).toEqual([]);
    expect(records.listHeldDeliveries(T0 + 1 + INTERVAL).map((row) => row.id)).toEqual(['bt_held']);
    expect(records.listHeldDeliveries(T0 + 1 + WINDOW)).toEqual([]);

    records.setDelivery('bt_held', 'failed', 'conversation-not-found', T0 + 2);
    expect(records.getBotTask('bt_held')).toMatchObject({ deliveryState: 'failed', deliveryError: 'conversation-not-found' });
    expect(records.listHeldDeliveries(T0 + 2 * INTERVAL)).toEqual([]);
  });
});
