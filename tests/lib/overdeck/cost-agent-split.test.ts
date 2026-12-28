/** PAN-7669 WI-5: an agent's billed and plan-covered usage, apart. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { getAgentCostSplit } from '../../../src/lib/overdeck/cost-agent-stats.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';

let previousHome: string | undefined;
let home: string;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'cost-agent-split-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

it('returns billed and covered usage apart, and leaves out an agent without a row', () => {
  const insert = getOverdeckDatabase().prepare('INSERT INTO cost_events (ts, agent_id, cost, input, output, source_file) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(1, 'billed', 0.25, 10, 5, null);
  insert.run(2, 'billed', 0.17, 1, 1, '/a/rollout.jsonl');
  insert.run(3, 'covered', 1.1, 100, 0, 'subscription-covered');
  insert.run(4, 'other', 9, 1, 1, null);

  const split = getAgentCostSplit(['billed', 'covered', 'none']);
  expect([...split.keys()].sort()).toEqual(['billed', 'covered']);
  expect(split.get('billed')!.billedUsd).toBeCloseTo(0.42);
  expect(split.get('billed')).toMatchObject({ coveredUsd: 0, tokens: 17 });
  expect(split.get('covered')).toEqual({ billedUsd: 0, coveredUsd: 1.1, tokens: 100 });
  expect(getAgentCostSplit([]).size).toBe(0);
});
