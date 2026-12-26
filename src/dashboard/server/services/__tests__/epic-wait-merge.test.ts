/** PAN-7138 NFR-1: a wait of an epic is a note. The merge gate answers the same with and without one. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { evaluateIssueMergeGate } from '../../../../lib/cloister/merge-gate.js';
import { emptyPrFacts, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import { addEpicItem, listEpicItems } from '../../../../lib/overdeck/epic-items.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';

// Both read git and projects.yaml; the gate is judged on the forge facts, as in merge-gate.test.ts.
vi.mock('../../../../lib/sageox/merge-guard.js', () => ({ sageoxMergeGuardForIssue: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../../lib/cloister/factory-proof-load.js', () => ({ readAcceptanceMergeDecision: vi.fn(async () => ({ mode: 'disabled', ok: true })) }));

const HEAD = 'dddd444400000000000000000000000000000000';
const facts: PrFacts = {
  ...emptyPrFacts('PAN-1'), forge: 'github', exists: true, open: true, url: 'https://github.com/eltmon/overdeck/pull/12', headSha: HEAD,
  headBranch: 'feature/pan-1', reviewDecision: 'APPROVED', approved: true, approvedAtHead: true, mergeable: true,
  checks: 'green', testChecks: 'green', testJobSucceeded: true,
};
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7138-merge-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('an open wait of the issue\'s pull request does not stop its merge', async () => {
  const gate = () => evaluateIssueMergeGate('PAN-1', { getFacts: async () => facts, ciTestsRequired: () => false });
  const before = await gate();
  expect(before.ready).toBe(true);

  addEpicItem({ epicKey: 'PAN-1', kind: 'wait', subject: 'github.com/eltmon/overdeck#12', target: 'github.com/eltmon/overdeck#13', until: 'merged' });

  expect(listEpicItems('PAN-1').map((item) => item.kind)).toEqual(['wait', 'kept']);
  expect(await gate()).toEqual(before);
});
