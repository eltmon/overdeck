/**
 * PAN-5950: runQualityGates carries the container readiness door's
 * `stackBroken` onto the infra-unavailable gate result, which is what the
 * verification runner reads to decide whether to rebuild the stack.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const door = vi.hoisted(() => ({ ensureGateContainerRunning: vi.fn() }));
vi.mock('../container-gate-readiness.js', () => door);

import { runQualityGates } from '../validation.js';

const gates = {
  'api-build': { command: './mvnw -q compile', container: true, container_name: 'tst-feature-tst-5950-api-1' },
};

beforeEach(() => {
  door.ensureGateContainerRunning.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('runQualityGates container readiness (PAN-5950)', () => {
  it.each([true, false])('marks an infra-unavailable container gate with the door\'s stackBroken=%s', async (stackBroken) => {
    door.ensureGateContainerRunning.mockResolvedValue({ ready: false, reason: 'workspace container is not running', stackBroken });

    const results = await runQualityGates(gates, '/projects/tst/workspaces/feature-tst-5950');

    expect(results).toEqual([expect.objectContaining({
      name: 'api-build',
      passed: false,
      infraUnavailable: true,
      stackBroken,
      error: 'workspace container is not running',
    })]);
  });
});
