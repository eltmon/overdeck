/**
 * PAN-6523: trial manifest assignment and validation (D-10). The scorecard
 * decision tests land in trial-scorecard, the next item on the same file.
 */
import { describe, expect, it } from 'vitest';

import { createTrialManifest, validateTrialManifest, type TrialCandidate } from '../factory-pilot/trial.js';

const PROJECTS = ['overdeck', 'krux'];
const SEED = 6523;

function candidate(issueId: string, complexity: TrialCandidate['complexity'], projectKey = 'overdeck'): TrialCandidate {
  return { issueId, projectKey, complexity };
}

function evenBlockCandidates(): TrialCandidate[] {
  const trivial = Array.from({ length: 8 }, (_, i) => candidate(`TRIV-${i}`, 'trivial'));
  const simple = Array.from({ length: 6 }, (_, i) => candidate(`SIMP-${i}`, 'simple'));
  const medium = Array.from({ length: 6 }, (_, i) => candidate(`MED-${i}`, 'medium'));
  return [...trivial, ...simple, ...medium];
}

describe('createTrialManifest', () => {
  it('is deterministic for the same seed and splits every block evenly into 10 factory / 10 control', () => {
    const candidates = evenBlockCandidates();

    const first = createTrialManifest({ candidates, projects: PROJECTS, costCapUsd: 500 }, SEED);
    const second = createTrialManifest({ candidates, projects: PROJECTS, costCapUsd: 500 }, SEED);

    expect(first).toEqual(second);
    if (!first.ok) throw new Error('expected an ok manifest');

    const { assignments } = first.manifest;
    expect(assignments.filter((a) => a.arm === 'factory')).toHaveLength(10);
    expect(assignments.filter((a) => a.arm === 'control')).toHaveLength(10);

    for (const complexity of ['trivial', 'simple', 'medium'] as const) {
      const block = assignments.filter((a) => a.complexity === complexity);
      const factoryInBlock = block.filter((a) => a.arm === 'factory').length;
      expect(factoryInBlock).toBe(block.length / 2);
    }
  });

  it('refuses malformed input with the matching reason, checked in order', () => {
    const candidates = evenBlockCandidates();

    const wrongCount = createTrialManifest({ candidates: candidates.slice(1), projects: PROJECTS, costCapUsd: 500 }, SEED);
    expect(wrongCount).toEqual({ ok: false, reason: 'wrong-count' });

    const duplicateIssue = [...candidates.slice(0, 19), { ...candidates[0]! }];
    expect(createTrialManifest({ candidates: duplicateIssue, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'duplicate-issue',
    });

    const notOptedIn = candidates.map((c, i) => (i === 0 ? { ...c, projectKey: 'unregistered-project' } : c));
    expect(createTrialManifest({ candidates: notOptedIn, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'not-opted-in',
    });

    const notLowRisk = candidates.map((c, i) => (i === 0 ? { ...c, complexity: 'epic' as TrialCandidate['complexity'] } : c));
    expect(createTrialManifest({ candidates: notLowRisk, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'not-low-risk',
    });

    const oddBlock = [
      ...Array.from({ length: 9 }, (_, i) => candidate(`TRIV-${i}`, 'trivial')),
      ...Array.from({ length: 6 }, (_, i) => candidate(`SIMP-${i}`, 'simple')),
      ...Array.from({ length: 5 }, (_, i) => candidate(`MED-${i}`, 'medium')),
    ];
    expect(oddBlock).toHaveLength(20);
    expect(createTrialManifest({ candidates: oddBlock, projects: PROJECTS, costCapUsd: 500 }, SEED)).toEqual({
      ok: false,
      reason: 'odd-block',
    });
  });
});

describe('validateTrialManifest', () => {
  it('rejects an uneven arm split or a wrong version as malformed', () => {
    const created = createTrialManifest({ candidates: evenBlockCandidates(), projects: PROJECTS, costCapUsd: 500 }, SEED);
    if (!created.ok) throw new Error('expected an ok manifest');

    const unevenAssignments = [...created.manifest.assignments];
    const firstControlIndex = unevenAssignments.findIndex((a) => a.arm === 'control');
    unevenAssignments[firstControlIndex] = { ...unevenAssignments[firstControlIndex]!, arm: 'factory' };

    expect(validateTrialManifest({ ...created.manifest, assignments: unevenAssignments })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(validateTrialManifest({ ...created.manifest, v: 2 })).toEqual({ ok: false, reason: 'malformed' });
  });
});
