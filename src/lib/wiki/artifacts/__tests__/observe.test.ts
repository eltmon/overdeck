import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { readObservations, recordObservation } from '../observe.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-observe-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('observations', () => {
  it('readObservations returns an empty object when live.yaml is absent', async () => {
    expect(await readObservations(dir)).toEqual({});
  });

  it('recordObservation stores version, updated_at and the injected now', async () => {
    await recordObservation(dir, 'demo', {
      version: 'v2',
      updated_at: '2026-12-09T00:00:00Z',
      now: new Date('2026-12-10T08:30:00.000Z'),
    });
    expect(await readObservations(dir)).toEqual({
      demo: { version: 'v2', updated_at: '2026-12-09T00:00:00Z', observed_at: '2026-12-10T08:30:00.000Z' },
    });
  });

  it('recordObservation adds a slug and keeps the others', async () => {
    await recordObservation(dir, 'zeta', {
      version: 'z1',
      updated_at: '2026-12-01T00:00:00Z',
      now: new Date('2026-12-02T00:00:00.000Z'),
    });
    await recordObservation(dir, 'alpha', {
      version: 'a1',
      updated_at: '2026-12-03T00:00:00Z',
      now: new Date('2026-12-04T00:00:00.000Z'),
    });

    const parsed = parseYaml(await readFile(join(dir, 'raw/artifacts/live.yaml'), 'utf8')) as {
      artifacts: Record<string, unknown>;
    };
    expect(Object.keys(parsed.artifacts)).toEqual(['alpha', 'zeta']);
    expect(parsed.artifacts.zeta).toEqual({
      version: 'z1',
      updated_at: '2026-12-01T00:00:00Z',
      observed_at: '2026-12-02T00:00:00.000Z',
    });
  });

  it('recordObservation replaces an earlier observation of the same slug', async () => {
    await recordObservation(dir, 'demo', { version: 'v1', updated_at: 'a', now: new Date('2026-12-01T00:00:00Z') });
    await recordObservation(dir, 'demo', { version: 'v2', updated_at: 'b', now: new Date('2026-12-02T00:00:00Z') });
    expect((await readObservations(dir)).demo.version).toBe('v2');
  });
});
