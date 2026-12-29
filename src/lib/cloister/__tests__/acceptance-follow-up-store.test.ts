import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  listFollowUps,
  nextFollowUpNumber,
  writeFollowUpAnswer,
  writeFollowUp,
  writeFollowUpOutcome,
  type FollowUpRecord,
} from '../acceptance-follow-up-store.js';

let home: string;
let dir: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'follow-up-store-'));
  vi.stubEnv('OVERDECK_HOME', home);
  dir = join(home, 'acceptance', 'followups', 'proj', 'PAN-1');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function record(number: number, overrides: Partial<FollowUpRecord> = {}): FollowUpRecord {
  return {
    version: 1, number, projectKey: 'proj', issueId: 'PAN-1', criterion: { itemId: 'sync', subItemId: 'sync.ac1' },
    scenarioId: 'offline-reconnect', scenarioDigest: 'sha256:s', evaluationId: 'e', receiptKey: 'k', commit: 'b'.repeat(40),
    observations: [{ name: 'edits sent', expected: '3', actual: '6', passed: false }],
    target: 'agent-pan-1', sentBy: 'conv-operator-1', message: `message ${number}`, createdAt: '2026-12-01T10:00:00.000Z', ...overrides,
  };
}

describe('acceptance follow-up store', () => {
  it('has nothing for an issue without follow-ups, and creates no folder to say so', async () => {
    expect(await listFollowUps('proj', 'PAN-1')).toEqual([]);
    expect(await nextFollowUpNumber('proj', 'PAN-1')).toBe(1);
    await expect(readdir(dir)).rejects.toThrow();
  });

  it('reads follow-ups back oldest first, with an outcome or none', async () => {
    await writeFollowUp(record(2));
    await writeFollowUp(record(1));
    await writeFollowUpOutcome(record(1), { state: 'queued', reason: 'held', at: 'x' });
    expect(await listFollowUps('proj', 'pan-1')).toEqual([
      { record: record(1), outcome: { state: 'queued', reason: 'held', at: 'x' }, answers: [] },
      { record: record(2), outcome: null, answers: [] },
    ]);
    expect(await nextFollowUpNumber('proj', 'pan-1')).toBe(3);
  });

  it('never rewrites a record or an outcome', async () => {
    expect(await writeFollowUp(record(1))).toBe(true);
    expect(await writeFollowUp(record(1, { message: 'other' }))).toBe(false);
    expect(await writeFollowUpOutcome(record(1), { state: 'delivered', reason: null, at: 'x' })).toBe(true);
    expect(await writeFollowUpOutcome(record(1), { state: 'not-sent', reason: 'no', at: 'y' })).toBe(false);
    const [stored] = await listFollowUps('proj', 'PAN-1');
    expect(stored).toMatchObject({ record: { message: 'message 1' }, outcome: { state: 'delivered' } });
  });

  it('keeps the number of a cut-off record taken, and reads a cut-off outcome as none', async () => {
    await writeFollowUp(record(1));
    await writeFile(join(dir, '0001.outcome.json'), '{"state":"deliv');
    await writeFile(join(dir, '0002.json'), '{"version":1');
    expect(await listFollowUps('proj', 'PAN-1')).toEqual([{ record: record(1), outcome: null, answers: [] }]);
    expect(await nextFollowUpNumber('proj', 'PAN-1')).toBe(3);
  });

  it('numbers the answers of each follow-up, also when two arrive at once', async () => {
    await writeFollowUp(record(1));
    const answer = { status: 'done' as const, body: 'fixed', from: 'agent-pan-1', commit: null, at: 'x' };
    const seqs = await Promise.all([writeFollowUpAnswer(record(1), answer), writeFollowUpAnswer(record(1), { ...answer, status: 'blocked' })]);
    expect(seqs.sort()).toEqual([1, 2]);
    const [stored] = await listFollowUps('proj', 'PAN-1');
    expect(stored?.answers.map((a) => a.seq)).toEqual([1, 2]);
    expect(stored?.answers.map((a) => a.status).sort()).toEqual(['blocked', 'done']);
  });

  it('refuses names that are no safe path', async () => {
    await expect(writeFollowUp(record(1, { projectKey: '../x' }))).rejects.toThrow(/Invalid acceptance follow-up path/);
    expect(await listFollowUps('proj', '../PAN-1')).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  });

  it('stores the record as readable JSON under its four-digit number', async () => {
    await writeFollowUp(record(1));
    expect(JSON.parse(await readFile(join(dir, '0001.json'), 'utf8'))).toEqual(record(1));
  });
});
