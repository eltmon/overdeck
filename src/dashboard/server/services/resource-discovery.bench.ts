import { performance } from 'node:perf_hooks';

import { beforeAll, describe, expect, it } from 'vitest';

import { discoverResourceAllocatedIssuesFresh } from './resource-discovery.js';

const DISCOVERY_TARGET_MS = 1_000;

/**
 * PAN-862 acceptance evidence.
 *
 * Target from review / PRD: discovery completes in < 1s for the current workload
 * (28 worktrees, 124 branches). This file now provides both a benchmark for local
 * profiling and a CI-visible assertion that fails if the uncached path exceeds the
 * accepted threshold.
 *
 * Recommended invocation:
 *   VITEST_INCLUDE_BENCH=1 npx vitest run src/dashboard/server/services/resource-discovery.bench.ts
 */

describe('discoverResourceAllocatedIssuesFresh', () => {
  beforeAll(async () => {
    // Prime long-lived singleton dependencies (issue service, module init, V8 JIT)
    // outside the measured test. The gate is for steady-state discovery latency.
    await discoverResourceAllocatedIssuesFresh();
  });

  it(`completes a full uncached discovery pass in under ${DISCOVERY_TARGET_MS}ms`, async () => {
    const startedAt = performance.now();
    await discoverResourceAllocatedIssuesFresh();
    const durationMs = performance.now() - startedAt;

    expect(durationMs).toBeLessThan(DISCOVERY_TARGET_MS);
  });

  it('measures a full uncached discovery pass', async ({ bench }) => {
    await bench('completes a full uncached discovery pass', async () => {
      await discoverResourceAllocatedIssuesFresh();
    }).run();
  });
});
