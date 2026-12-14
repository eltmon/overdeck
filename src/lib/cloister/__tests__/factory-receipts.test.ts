import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  acceptanceStoreRoot,
  acquireEvaluationLock,
  criterionKey,
  latestReceipts,
  listReceipts,
  readReceipt,
  receiptKey,
  resolveEvidenceUri,
  writeReceipt,
  type AcceptanceReceipt,
} from '../factory-receipts.js';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  savedHome = process.env.OVERDECK_HOME;
  home = await mkdtemp(join(tmpdir(), 'factory-receipts-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

function receipt(overrides: Partial<AcceptanceReceipt> = {}): AcceptanceReceipt {
  return {
    version: 1,
    evaluationId: randomUUID(),
    projectKey: 'proj',
    issueId: 'pan-1',
    criterion: { itemId: 'intake', subItemId: 'intake.ac1' },
    scenarioId: 'dedupe',
    scenarioDigest: `sha256:${'c'.repeat(64)}`,
    environment: 'local',
    scenario: null,
    commit: COMMIT_A,
    repoKey: 'proj',
    baseCommit: 'd'.repeat(40),
    outcome: 'pass',
    observations: [{ name: 'success', expected: '1 run(s)', actual: '1 run(s)', passed: true }],
    fixtures: null,
    evaluator: {
      kind: 'process',
      interpreter: 'node',
      runnerPath: 'acceptance/dedupe.mjs',
      runnerBlob: 'e'.repeat(40),
      timeoutMs: 300_000,
      exitCode: 0,
      durationMs: 120,
    },
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:00:01.000Z',
    evidence: { uri: '', files: [], dropped: ['trace.zip'] },
    ...overrides,
  };
}

describe('writeReceipt and readReceipt', () => {
  it('round-trips a receipt with its evidence', async () => {
    const input = receipt();
    const stored = await writeReceipt(input, [
      { name: 'evaluator.log', content: 'ok\n' },
      { name: 'fixtures/retry.json', content: Buffer.from('{}') },
    ]);

    expect(stored.issueId).toBe('PAN-1');
    expect(stored.evidence.uri).toBe(`overdeck-evidence://proj/PAN-1/${input.evaluationId}`);
    expect(stored.evidence.dropped).toEqual(['trace.zip']);
    expect(stored.evidence.files).toEqual([
      { name: 'evaluator.log', bytes: 3, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { name: 'fixtures/retry.json', bytes: 2, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    expect(await readReceipt('proj', 'PAN-1', input.evaluationId)).toEqual(stored);
    expect(await readReceipt('proj', 'pan-1', input.evaluationId)).toEqual(stored);

    const evidenceDir = resolveEvidenceUri(stored.evidence.uri);
    expect(evidenceDir).not.toBeNull();
    expect(await readFile(join(evidenceDir!, 'fixtures', 'retry.json'), 'utf8')).toBe('{}');
    expect((await stat(join(evidenceDir!, 'evaluator.log'))).mode & 0o777).toBe(0o444);
    expect((await readdir(join(acceptanceStoreRoot(), 'proj', 'PAN-1', input.evaluationId))).sort()).toEqual([
      'evidence',
      'receipt.json',
    ]);
  });

  it('refuses a second write with the same evaluation ID and keeps the first receipt read-only and unchanged', async () => {
    const input = receipt();
    await writeReceipt(input, [{ name: 'evaluator.log', content: 'first' }]);
    const receiptPath = join(acceptanceStoreRoot(), 'proj', 'PAN-1', input.evaluationId, 'receipt.json');
    const before = await readFile(receiptPath);

    await expect(writeReceipt({ ...input, outcome: 'fail' }, [{ name: 'evaluator.log', content: 'second' }])).rejects.toThrow(
      /already exists/,
    );

    expect(await readFile(receiptPath)).toEqual(before);
    expect((await stat(receiptPath)).mode & 0o777).toBe(0o444);
  });

  it.each([
    ['project key', { projectKey: '../x' }],
    ['issue ID', { issueId: 'pan-1/../x' }],
  ])('rejects an invalid %s and creates no directory', async (_label, overrides) => {
    await expect(writeReceipt(receipt(overrides), [])).rejects.toThrow(/Invalid acceptance receipt path/);
    expect(existsSync(acceptanceStoreRoot())).toBe(false);
    expect(existsSync(join(home, 'x'))).toBe(false);
    expect(existsSync(join(home, 'acceptance', 'x'))).toBe(false);
  });

  it('rejects an evidence name that leaves the evidence directory', async () => {
    await expect(writeReceipt(receipt(), [{ name: '../receipt.json', content: 'x' }])).rejects.toThrow(/evidence name/);
    expect(existsSync(acceptanceStoreRoot())).toBe(false);
  });
});

describe('listReceipts and latestReceipts', () => {
  it('lists newest first and skips unreadable directories', async () => {
    const older = await writeReceipt(receipt({ finishedAt: '2026-12-01T00:00:01.000Z' }), []);
    const newer = await writeReceipt(receipt({ finishedAt: '2026-12-02T00:00:01.000Z' }), []);
    const issueDir = join(acceptanceStoreRoot(), 'proj', 'PAN-1');
    const foreign = join(issueDir, randomUUID());
    await mkdir(foreign);
    await writeFile(join(foreign, 'receipt.json'), '{"version":2}');
    await mkdir(join(issueDir, randomUUID()));
    await mkdir(join(issueDir, 'not-an-evaluation'));

    expect((await listReceipts('proj', 'PAN-1')).map((r) => r.evaluationId)).toEqual([
      newer.evaluationId,
      older.evaluationId,
    ]);
    expect(await listReceipts('proj', 'PAN-2')).toEqual([]);
    expect(await listReceipts('../x', 'PAN-1')).toEqual([]);
  });

  it('keeps the newest receipt per criterion and honors filter.commit', async () => {
    const older = await writeReceipt(receipt({ commit: COMMIT_A, finishedAt: '2026-12-01T00:00:00.000Z' }), []);
    const newer = await writeReceipt(receipt({ commit: COMMIT_B, finishedAt: '2026-12-03T00:00:00.000Z' }), []);
    const otherCriterion = await writeReceipt(
      receipt({ criterion: { itemId: 'intake', subItemId: 'intake.ac2' }, finishedAt: '2026-12-02T00:00:00.000Z' }),
      [],
    );
    const key = criterionKey({ itemId: 'intake', subItemId: 'intake.ac1' });

    const latest = await latestReceipts('proj', 'PAN-1');
    expect(latest.size).toBe(2);
    expect(latest.get(key)?.evaluationId).toBe(newer.evaluationId);
    expect(latest.get('intake\u0000intake.ac2')?.evaluationId).toBe(otherCriterion.evaluationId);

    const atA = await latestReceipts('proj', 'PAN-1', { commit: COMMIT_A });
    expect([...atA.values()].map((r) => r.evaluationId).sort()).toEqual(
      [older.evaluationId, otherCriterion.evaluationId].sort(),
    );
    expect(atA.get(key)?.evaluationId).toBe(older.evaluationId);
  });
});

describe('receiptKey and resolveEvidenceUri', () => {
  it('builds one key per (project, issue, criterion, commit, digest, environment)', () => {
    const base = receipt();
    const retried = { ...base, issueId: 'PAN-1', evaluationId: randomUUID() };
    expect(receiptKey(base)).toBe(receiptKey(retried));
    expect(receiptKey({ ...base, commit: COMMIT_B })).not.toBe(receiptKey(base));
    expect(receiptKey({ ...base, environment: null })).not.toBe(receiptKey(base));
  });

  it('maps a valid URI to the evidence directory and rejects traversal', () => {
    const id = randomUUID();
    expect(resolveEvidenceUri(`overdeck-evidence://proj/PAN-1/${id}`)).toBe(
      join(home, 'acceptance', 'receipts', 'proj', 'PAN-1', id, 'evidence'),
    );
    expect(resolveEvidenceUri('overdeck-evidence://../etc/passwd/x')).toBeNull();
    expect(resolveEvidenceUri(`overdeck-evidence://proj/PAN-1/${id}/extra`)).toBeNull();
    expect(resolveEvidenceUri(`file://proj/PAN-1/${id}`)).toBeNull();
    expect(resolveEvidenceUri('overdeck-evidence://proj/PAN-1/not-a-uuid')).toBeNull();
  });
});

describe('acquireEvaluationLock', () => {
  it('refuses a held lock and grants it again after release', async () => {
    const first = await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000);
    expect(first).not.toBeNull();
    expect(await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000)).toBeNull();
    expect(await acquireEvaluationLock('key-2', 'proj', 'PAN-1', 60_000)).not.toBeNull();

    await first!.release();
    const again = await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000);
    expect(again).not.toBeNull();
    await again!.release();
  });

  it('takes over a lock older than staleAfterMs, and the old holder cannot release the new lock', async () => {
    const stale = await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000);
    expect(stale).not.toBeNull();
    const locksDir = join(acceptanceStoreRoot(), 'proj', 'PAN-1', '.locks');
    const [lockFile] = await readdir(locksDir);
    const twoMinutesAgo = new Date(Date.now() - 120_000);
    await utimes(join(locksDir, lockFile), twoMinutesAgo, twoMinutesAgo);

    const fresh = await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000);
    expect(fresh).not.toBeNull();

    await stale!.release();
    expect(await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000)).toBeNull();
    await fresh!.release();
    expect(await readdir(locksDir)).toEqual([]);
  });
});

describe('receipt store hardening', () => {
  it('accepts tracker IDs without a hyphen, such as Rally IDs', async () => {
    const stored = await writeReceipt(receipt({ issueId: 'f29698' }), []);
    expect(stored.issueId).toBe('F29698');
    expect(await listReceipts('proj', 'F29698')).toHaveLength(1);
    expect(resolveEvidenceUri(stored.evidence.uri)).toBe(
      join(home, 'acceptance', 'receipts', 'proj', 'F29698', stored.evaluationId, 'evidence'),
    );
  });

  it('rejects an evidence name that is also a directory of another name, creating nothing', async () => {
    const input = receipt();
    await expect(
      writeReceipt(input, [
        { name: 'notes', content: 'a' },
        { name: 'notes/retry.json', content: 'b' },
      ]),
    ).rejects.toThrow(/both a file and a directory/);
    expect(existsSync(join(acceptanceStoreRoot(), 'proj', 'PAN-1', input.evaluationId))).toBe(false);
  });

  it('removes the evaluation directory after a failed write, so the same ID can be written again', async () => {
    const input = receipt();
    await expect(
      writeReceipt(input, [{ name: 'evaluator.log', content: 42 as unknown as string }]),
    ).rejects.toThrow();
    expect(existsSync(join(acceptanceStoreRoot(), 'proj', 'PAN-1', input.evaluationId))).toBe(false);

    const stored = await writeReceipt(input, [{ name: 'evaluator.log', content: 'ok' }]);
    expect(await readReceipt('proj', 'PAN-1', input.evaluationId)).toEqual(stored);
  });

  it('skips a stored receipt whose required fields are missing or malformed', async () => {
    const good = await writeReceipt(receipt(), []);
    const issueDir = join(acceptanceStoreRoot(), 'proj', 'PAN-1');
    const { evaluator: _evaluator, ...withoutEvaluator } = good;
    const broken = [
      { ...withoutEvaluator, evaluationId: randomUUID() },
      { ...good, evaluationId: randomUUID(), observations: [{ name: 'a' }] },
      { ...good, evaluationId: randomUUID(), evidence: { uri: good.evidence.uri, files: [] } },
    ];
    for (const record of broken) {
      await mkdir(join(issueDir, record.evaluationId));
      await writeFile(join(issueDir, record.evaluationId, 'receipt.json'), JSON.stringify(record));
      expect(await readReceipt('proj', 'PAN-1', record.evaluationId)).toBeNull();
    }
    expect((await listReceipts('proj', 'PAN-1')).map((r) => r.evaluationId)).toEqual([good.evaluationId]);
  });

  it('keeps a held lock fresh with its heartbeat, so it is not taken over', async () => {
    const held = await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000);
    expect(held).not.toBeNull();
    const locksDir = join(acceptanceStoreRoot(), 'proj', 'PAN-1', '.locks');
    const [lockFile] = await readdir(locksDir);
    const twoMinutesAgo = new Date(Date.now() - 120_000);
    await utimes(join(locksDir, lockFile), twoMinutesAgo, twoMinutesAgo);

    await held!.refresh();
    expect(Date.now() - (await stat(join(locksDir, lockFile))).mtimeMs).toBeLessThan(60_000);
    expect(await acquireEvaluationLock('key-1', 'proj', 'PAN-1', 60_000)).toBeNull();
    await held!.release();
    expect(await readdir(locksDir)).toEqual([]);
  });
});
