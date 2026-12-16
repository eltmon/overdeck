/**
 * PAN-6523: the software factory pilot's opt-in trial. See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)". Test-only:
 * no product code, route, CLI verb or UI (D-1). Assignment never calls
 * Math.random — it uses an inline seeded mulberry32 PRNG (D-7) so the same
 * candidates and seed always produce the same manifest.
 */

export type TrialComplexity = 'trivial' | 'simple' | 'medium';
export type TrialArm = 'factory' | 'control';

export interface TrialCandidate {
  issueId: string;
  projectKey: string;
  complexity: TrialComplexity;
}

export interface TrialAssignment {
  issueId: string;
  projectKey: string;
  complexity: TrialComplexity;
  arm: TrialArm;
}

export interface TrialManifest {
  v: 1;
  seed: number;
  projects: string[];
  costCapUsd: number;
  windowDays: 7;
  assignments: TrialAssignment[];
}

export type TrialManifestRejectReason = 'wrong-count' | 'duplicate-issue' | 'not-opted-in' | 'not-low-risk' | 'odd-block';

export interface CreateTrialManifestInput {
  candidates: readonly TrialCandidate[];
  projects: readonly string[];
  costCapUsd: number;
}

const TRIAL_COMPLEXITIES: readonly TrialComplexity[] = ['trivial', 'simple', 'medium'];

/** Inline mulberry32: deterministic, seeded, never Math.random (D-7). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle driven by the given PRNG, so the result is reproducible. */
function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const swap = result[i]!;
    result[i] = result[j]!;
    result[j] = swap;
  }
  return result;
}

/**
 * D-10: exactly 20 candidates, unique ids, every projectKey opted in, every
 * complexity one of the three low-risk tiers, and every complexity block an
 * even size. Each block is shuffled with the seeded PRNG and alternated
 * factory/control so every block splits evenly and the arms are 10 and 10.
 * Checks run in the order below; nothing throws.
 */
export function createTrialManifest(
  input: CreateTrialManifestInput,
  seed: number,
): { ok: true; manifest: TrialManifest } | { ok: false; reason: TrialManifestRejectReason } {
  const { candidates, projects, costCapUsd } = input;

  if (candidates.length !== 20) return { ok: false, reason: 'wrong-count' };

  const seenIds = new Set<string>();
  for (const candidate of candidates) {
    if (seenIds.has(candidate.issueId)) return { ok: false, reason: 'duplicate-issue' };
    seenIds.add(candidate.issueId);
  }

  const projectSet = new Set(projects);
  for (const candidate of candidates) {
    if (!projectSet.has(candidate.projectKey)) return { ok: false, reason: 'not-opted-in' };
  }

  for (const candidate of candidates) {
    if (!TRIAL_COMPLEXITIES.includes(candidate.complexity)) return { ok: false, reason: 'not-low-risk' };
  }

  const byComplexity = new Map<TrialComplexity, TrialCandidate[]>();
  for (const candidate of candidates) {
    const block = byComplexity.get(candidate.complexity) ?? [];
    block.push(candidate);
    byComplexity.set(candidate.complexity, block);
  }
  for (const block of byComplexity.values()) {
    if (block.length % 2 !== 0) return { ok: false, reason: 'odd-block' };
  }

  const rng = mulberry32(seed);
  const assignments: TrialAssignment[] = [];
  for (const complexity of TRIAL_COMPLEXITIES) {
    const block = byComplexity.get(complexity);
    if (!block) continue;
    const shuffled = shuffle(block, rng);
    shuffled.forEach((candidate, index) => {
      assignments.push({
        issueId: candidate.issueId,
        projectKey: candidate.projectKey,
        complexity: candidate.complexity,
        arm: index % 2 === 0 ? 'factory' : 'control',
      });
    });
  }

  return {
    ok: true,
    manifest: { v: 1, seed, projects: [...projects], costCapUsd, windowDays: 7, assignments },
  };
}

/** Re-checks shape and the 10/10 split on untrusted (e.g. persisted) input; never throws. */
export function validateTrialManifest(raw: unknown): { ok: true; manifest: TrialManifest } | { ok: false; reason: 'malformed' } {
  const malformed = { ok: false, reason: 'malformed' as const };
  if (typeof raw !== 'object' || raw === null) return malformed;
  const record = raw as Record<string, unknown>;

  if (record['v'] !== 1) return malformed;
  if (typeof record['seed'] !== 'number') return malformed;
  const projectsField = record['projects'];
  if (!Array.isArray(projectsField) || !projectsField.every((p) => typeof p === 'string')) return malformed;
  if (typeof record['costCapUsd'] !== 'number') return malformed;
  if (record['windowDays'] !== 7) return malformed;
  const assignmentsField = record['assignments'];
  if (!Array.isArray(assignmentsField)) return malformed;

  const projectSet = new Set(projectsField as string[]);
  const assignments: TrialAssignment[] = [];
  let factoryCount = 0;
  let controlCount = 0;
  for (const entry of assignmentsField) {
    if (typeof entry !== 'object' || entry === null) return malformed;
    const a = entry as Record<string, unknown>;
    if (typeof a['issueId'] !== 'string') return malformed;
    if (typeof a['projectKey'] !== 'string' || !projectSet.has(a['projectKey'])) return malformed;
    if (!TRIAL_COMPLEXITIES.includes(a['complexity'] as TrialComplexity)) return malformed;
    if (a['arm'] !== 'factory' && a['arm'] !== 'control') return malformed;
    if (a['arm'] === 'factory') factoryCount += 1;
    else controlCount += 1;
    assignments.push({
      issueId: a['issueId'],
      projectKey: a['projectKey'],
      complexity: a['complexity'] as TrialComplexity,
      arm: a['arm'],
    });
  }

  if (factoryCount !== 10 || controlCount !== 10) return malformed;

  return {
    ok: true,
    manifest: {
      v: 1,
      seed: record['seed'] as number,
      projects: [...(projectsField as string[])],
      costCapUsd: record['costCapUsd'] as number,
      windowDays: 7,
      assignments,
    },
  };
}
