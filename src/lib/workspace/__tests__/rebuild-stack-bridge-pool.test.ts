import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { isEvictionSpentError } from '../../docker-bridge-pool.js';
import {
  composeUpRecoveringBridgePool,
  type EvictionCandidate,
  type EvictionResult,
} from '../bridge-pool-eviction.js';

const DAEMON_LINE = 'failed to create network overdeck-feature-pan-1_devnet: Error response from daemon: all predefined address pools have been fully subnetted';
const POOL_REFUSAL = [
  'Command failed: docker compose -f .devcontainer/docker-compose.devcontainer.yml -p overdeck-feature-pan-1 up -d --build',
  ' Network overdeck-feature-pan-1_devnet  Creating',
  ' Network overdeck-feature-pan-1_devnet  Error',
  DAEMON_LINE,
].join('\n');
const BUILD_FAILURE = 'failed to solve: process "/bin/sh -c bun install" did not complete successfully: exit code: 1';

const VICTIM: EvictionCandidate = {
  composeProject: 'myn-feature-min-1209',
  issueId: 'MIN-1209',
  workspacePath: '/ws/feature-min-1209',
  containers: [],
  networks: ['myn-feature-min-1209_devnet'],
  idleSinceMs: 0,
};

/** An `up` that fails with each given message in turn, then succeeds. */
function scriptedUp(failures: string[]) {
  let runs = 0;
  const up = Effect.suspend(() => {
    const failure = failures[runs];
    runs += 1;
    return failure === undefined ? Effect.void : Effect.fail(new Error(failure));
  });
  return { up, runs: () => runs };
}

async function run(failures: string[], evictResult: EvictionResult) {
  const scripted = scriptedUp(failures);
  const record = vi.fn(async () => null);
  const evict = vi.fn(async () => evictResult);
  const onProgress = vi.fn();
  const outcome = await Effect.runPromise(composeUpRecoveringBridgePool(
    { up: scripted.up, issueId: 'pan-1', composeProject: 'overdeck-feature-pan-1', onProgress },
    { record, evict },
  ).pipe(Effect.match({
    onFailure: (error) => ({ ok: false, message: error.message }),
    onSuccess: () => ({ ok: true, message: null as string | null }),
  })));
  return { ok: outcome.ok, message: outcome.message, runs: scripted.runs(), record, evict, onProgress };
}

const evicted = (networksFreed = true): EvictionResult => ({
  kind: 'evicted',
  victim: VICTIM,
  networks: networksFreed ? ['myn-feature-min-1209_devnet'] : [],
  networksRemaining: networksFreed ? [] : ['x_devnet'],
  networksFreed,
});

describe('composeUpRecoveringBridgePool (PAN-6752)', () => {
  it('records the refusal, evicts one stack and succeeds on the second up', async () => {
    const result = await run([POOL_REFUSAL], evicted());
    expect(result.ok).toBe(true);
    expect(result.runs).toBe(2);
    expect(result.record).toHaveBeenCalledTimes(1);
    expect(result.evict).toHaveBeenCalledTimes(1);
    expect(result.evict).toHaveBeenCalledWith({ requesterIssueId: 'PAN-1', requesterProject: 'overdeck-feature-pan-1' });
    expect(result.onProgress).toHaveBeenCalledWith(expect.stringContaining('Brought down the stopped stack of MIN-1209'));
  });

  it('fails with the daemon line and the reason when no stack can be brought down', async () => {
    const result = await run([POOL_REFUSAL], { kind: 'none', reason: 'no-candidates' });
    expect(result.ok).toBe(false);
    expect(result.message).toContain(DAEMON_LINE);
    expect(result.message).toContain('No stopped workspace stack could be brought down to free a network (no-candidates)');
    expect(result.runs).toBe(1);
    expect(isEvictionSpentError(result.message)).toBe(false);
  });

  it('evicts once when Docker refuses again after the eviction', async () => {
    const result = await run([POOL_REFUSAL, POOL_REFUSAL], evicted());
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Docker still refused the network');
    expect(result.runs).toBe(2);
    expect(result.evict).toHaveBeenCalledTimes(1);
    expect(isEvictionSpentError(result.message)).toBe(true);
  });

  it('does not retry when the victim\'s network remains', async () => {
    const result = await run([POOL_REFUSAL], evicted(false));
    expect(result.ok).toBe(false);
    expect(result.message).toContain('but its network x_devnet remains');
    expect(result.runs).toBe(1);
    expect(isEvictionSpentError(result.message)).toBe(true);
  });

  it('passes any other failure through unchanged without recording or evicting', async () => {
    const result = await run([BUILD_FAILURE], evicted());
    expect(result.ok).toBe(false);
    expect(result.message).toBe(BUILD_FAILURE);
    expect(result.runs).toBe(1);
    expect(result.record).not.toHaveBeenCalled();
    expect(result.evict).not.toHaveBeenCalled();
  });
});
