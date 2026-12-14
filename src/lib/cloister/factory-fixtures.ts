/**
 * PAN-6513: deterministic synthetic provider fixtures for independent acceptance checks.
 *
 * Role: build the four synthetic delivery fixtures (`success`, `retry`,
 * `offline-reconnect`, `wrong-actor`) that the acceptance evaluator hands to a
 * scenario runner in `OVERDECK_ACCEPTANCE_FIXTURES_DIR`, and store or reload
 * them next to a receipt so a replay reuses the exact same bytes.
 *
 * Trust rule: fixtures are built only from the scenario ID, by construction.
 * They contain no secrets, no URLs and nothing from a provider, and no real
 * provider is ever contacted to make or replay them. A stored set is accepted
 * only when its canonical digest still matches the digest in the receipt.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '../xbrief/factory-cases.js';

export type FixtureKind = 'success' | 'retry' | 'offline-reconnect' | 'wrong-actor';

export const FIXTURE_KINDS: readonly FixtureKind[] = ['success', 'retry', 'offline-reconnect', 'wrong-actor'];

export interface SyntheticDelivery {
  deliveryId: string;
  eventId: string;
  sequence: number;
  at: string;
  reconnectedBefore: boolean;
  actor: { id: string; authorized: boolean };
  signature: 'synthetic-valid' | 'synthetic-invalid';
  payload: { action: 'start'; issue: 'SYN-1' };
}

export interface SyntheticFixture {
  version: 1;
  provider: 'synthetic';
  kind: FixtureKind;
  description: string;
  deliveries: SyntheticDelivery[];
  expect: { runs: number; rejected: number };
}

const BASE_TIME_MS = Date.parse('2026-01-01T00:00:00.000Z');
const AUTHORIZED_ACTOR = { id: 'synthetic-authorized', authorized: true } as const;
const INTRUDER_ACTOR = { id: 'synthetic-intruder', authorized: false } as const;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface DeliverySpec {
  event: number;
  sequence: number;
  reconnectedBefore?: boolean;
  intruder?: boolean;
}

function delivery(scenarioId: string, kind: FixtureKind, spec: DeliverySpec): SyntheticDelivery {
  return {
    deliveryId: `syn-dlv-${sha256Hex(`${scenarioId}:${kind}:d${spec.sequence}`).slice(0, 12)}`,
    eventId: `syn-evt-${sha256Hex(`${scenarioId}:${kind}:${spec.event}`).slice(0, 12)}`,
    sequence: spec.sequence,
    at: new Date(BASE_TIME_MS + spec.sequence * 1000).toISOString(),
    reconnectedBefore: spec.reconnectedBefore ?? false,
    actor: { ...(spec.intruder ? INTRUDER_ACTOR : AUTHORIZED_ACTOR) },
    signature: spec.intruder ? 'synthetic-invalid' : 'synthetic-valid',
    payload: { action: 'start', issue: 'SYN-1' },
  };
}

const FIXTURE_SPECS: Record<
  FixtureKind,
  { description: string; deliveries: DeliverySpec[]; expect: { runs: number; rejected: number } }
> = {
  success: {
    description: 'One authorized delivery of one event starts exactly one run.',
    deliveries: [{ event: 0, sequence: 0 }],
    expect: { runs: 1, rejected: 0 },
  },
  retry: {
    description: 'The provider retries one event with a new delivery ID; the event still starts one run.',
    deliveries: [
      { event: 0, sequence: 0 },
      { event: 0, sequence: 1 },
    ],
    expect: { runs: 1, rejected: 0 },
  },
  'offline-reconnect': {
    description:
      'The receiver reconnects and the provider redelivers the first event, then sends a second event; two runs start.',
    deliveries: [
      { event: 0, sequence: 0 },
      { event: 0, sequence: 1, reconnectedBefore: true },
      { event: 1, sequence: 2 },
    ],
    expect: { runs: 2, rejected: 0 },
  },
  'wrong-actor': {
    description: 'An unauthorized actor with an invalid signature sends one event; it is rejected and starts no run.',
    deliveries: [{ event: 0, sequence: 0, intruder: true }],
    expect: { runs: 0, rejected: 1 },
  },
};

/** Pure and deterministic: the same scenario ID always yields the same fixtures, in {@link FIXTURE_KINDS} order. */
export function buildSyntheticFixtures(scenarioId: string): SyntheticFixture[] {
  return FIXTURE_KINDS.map((kind) => {
    const spec = FIXTURE_SPECS[kind];
    return {
      version: 1,
      provider: 'synthetic',
      kind,
      description: spec.description,
      deliveries: spec.deliveries.map((d) => delivery(scenarioId, kind, d)),
      expect: { ...spec.expect },
    };
  });
}

/** `"sha256:" + sha256(canonicalJson(fixtures))`. */
export function fixturesDigest(fixtures: readonly SyntheticFixture[]): string {
  return `sha256:${sha256Hex(canonicalJson(fixtures))}`;
}

/** The exact bytes `writeFixtures` writes for one fixture (`<kind>.json`). */
export function fixtureFileContent(fixture: SyntheticFixture): string {
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

/** Write each fixture to `<dir>/<kind>.json`. */
export async function writeFixtures(dir: string, fixtures: readonly SyntheticFixture[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const fixture of fixtures) {
    await writeFile(join(dir, `${fixture.kind}.json`), fixtureFileContent(fixture), 'utf8');
  }
}

/**
 * Read the four stored fixtures from `<dir>/<kind>.json`. Returns null when a
 * file is missing or unreadable, or when the set's digest differs from
 * `expectedDigest` (a stored fixture was edited).
 */
export async function readStoredFixtures(dir: string, expectedDigest: string): Promise<SyntheticFixture[] | null> {
  const fixtures: SyntheticFixture[] = [];
  for (const kind of FIXTURE_KINDS) {
    try {
      fixtures.push(JSON.parse(await readFile(join(dir, `${kind}.json`), 'utf8')) as SyntheticFixture);
    } catch {
      return null;
    }
  }
  return fixturesDigest(fixtures) === expectedDigest ? fixtures : null;
}
