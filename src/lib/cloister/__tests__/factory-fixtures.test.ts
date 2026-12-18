import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FIXTURE_KINDS,
  buildSyntheticFixtures,
  fixturesDigest,
  readStoredFixtures,
  writeFixtures,
} from '../factory-fixtures.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'factory-fixtures-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('buildSyntheticFixtures', () => {
  it('is deterministic for one scenario ID and changes every eventId for another', () => {
    const first = buildSyntheticFixtures('checkout-guest');
    const second = buildSyntheticFixtures('checkout-guest');
    expect(second).toEqual(first);
    expect(fixturesDigest(second)).toBe(fixturesDigest(first));
    expect(fixturesDigest(first)).toMatch(/^sha256:[0-9a-f]{64}$/);

    const other = buildSyntheticFixtures('checkout-member');
    const ids = (fixtures: typeof first) => fixtures.flatMap((f) => f.deliveries.map((d) => d.eventId));
    const firstIds = ids(first);
    const otherIds = ids(other);
    expect(otherIds).toHaveLength(firstIds.length);
    otherIds.forEach((id, index) => expect(id).not.toBe(firstIds[index]));
    expect(fixturesDigest(other)).not.toBe(fixturesDigest(first));
  });

  it('returns the four kinds in order with the expected outcomes', () => {
    const fixtures = buildSyntheticFixtures('s1');
    expect(FIXTURE_KINDS).toEqual(['success', 'retry', 'offline-reconnect', 'wrong-actor']);
    expect(fixtures.map((f) => f.kind)).toEqual([...FIXTURE_KINDS]);
    expect(fixtures.map((f) => f.expect)).toEqual([
      { runs: 1, rejected: 0 },
      { runs: 1, rejected: 0 },
      { runs: 2, rejected: 0 },
      { runs: 0, rejected: 1 },
    ]);
    for (const fixture of fixtures) {
      expect(fixture.version).toBe(1);
      expect(fixture.provider).toBe('synthetic');
    }
  });

  it('builds the retry, offline-reconnect and wrong-actor deliveries from the table', () => {
    const [success, retry, reconnect, wrongActor] = buildSyntheticFixtures('s1');

    expect(success.deliveries).toHaveLength(1);
    expect(success.deliveries[0]).toMatchObject({
      sequence: 0,
      at: '2026-01-01T00:00:00.000Z',
      actor: { id: 'synthetic-authorized', authorized: true },
      signature: 'synthetic-valid',
      payload: { action: 'start', issue: 'SYN-1' },
    });

    expect(retry.deliveries).toHaveLength(2);
    expect(retry.deliveries[0].eventId).toBe(retry.deliveries[1].eventId);
    expect(retry.deliveries[0].deliveryId).not.toBe(retry.deliveries[1].deliveryId);
    expect(retry.deliveries.map((d) => d.at)).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z']);

    expect(reconnect.deliveries.map((d) => d.sequence)).toEqual([0, 1, 2]);
    expect(reconnect.deliveries.map((d) => d.reconnectedBefore)).toEqual([false, true, false]);
    expect(reconnect.deliveries[0].eventId).toBe(reconnect.deliveries[1].eventId);
    expect(reconnect.deliveries[2].eventId).not.toBe(reconnect.deliveries[0].eventId);

    expect(wrongActor.deliveries).toHaveLength(1);
    expect(wrongActor.deliveries[0].actor).toEqual({ id: 'synthetic-intruder', authorized: false });
    expect(wrongActor.deliveries[0].signature).toBe('synthetic-invalid');
  });

  it('contains no URL in any fixture string', () => {
    const text = JSON.stringify(buildSyntheticFixtures('s1'));
    expect(text).not.toContain('http://');
    expect(text).not.toContain('https://');
  });
});

describe('writeFixtures and readStoredFixtures', () => {
  it('round-trips the written fixtures', async () => {
    const fixtures = buildSyntheticFixtures('s1');
    await writeFixtures(dir, fixtures);
    expect(await readStoredFixtures(dir, fixturesDigest(fixtures))).toEqual(fixtures);
  });

  it('returns null when one stored file was edited', async () => {
    const fixtures = buildSyntheticFixtures('s1');
    const digest = fixturesDigest(fixtures);
    await writeFixtures(dir, fixtures);
    const path = join(dir, 'retry.json');
    const edited = JSON.parse(await readFile(path, 'utf8'));
    edited.expect.runs = 2;
    await writeFile(path, JSON.stringify(edited), 'utf8');
    expect(await readStoredFixtures(dir, digest)).toBeNull();
  });

  it('returns null when a stored file is missing', async () => {
    const fixtures = buildSyntheticFixtures('s1');
    await writeFixtures(dir, fixtures.slice(0, 3));
    expect(await readStoredFixtures(dir, fixturesDigest(fixtures))).toBeNull();
  });
});
