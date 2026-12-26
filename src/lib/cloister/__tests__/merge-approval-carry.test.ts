import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../merge-train-deps.js', () => ({ buildRealReconcileDeps: vi.fn(), gitPatchId: vi.fn() }));
vi.mock('../pr-facts.js', () => ({ getPrFacts: vi.fn() }));

import { carryApprovalAcrossCatchUp } from '../merge-approval-carry.js';

const FROM = 'a'.repeat(40);
const TO = 'b'.repeat(40);
const input = { issueId: 'PAN-7176', from: FROM, to: TO, targetBranch: 'main', cwd: '/w', env: {} };

function deps(patches: Record<string, string>, heads: string[] = [TO]) {
  let read = 0;
  return {
    git: vi.fn(async (args: string[]) => (args[0] === 'merge-base' ? `base-of-${args[1]}` : 'main-sha')),
    patchId: vi.fn(async (_base: string, head: string) => patches[head] ?? ''),
    readHead: vi.fn(async () => heads[Math.min(read++, heads.length - 1)]!),
    carry: vi.fn(async () => true),
  };
}

describe('carryApprovalAcrossCatchUp (PAN-7238)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('carries the approval when the patch is the same', async () => {
    const d = deps({ [FROM]: 'p1', [TO]: 'p1' });
    await expect(carryApprovalAcrossCatchUp(input, d)).resolves.toBe(true);
    expect(d.carry).toHaveBeenCalledWith('PAN-7176', { from: FROM, to: TO, patchId: 'p1' });
  });

  it.each([['a changed patch', { [FROM]: 'p1', [TO]: 'p2' }], ['an empty patch', {}]])('does not carry %s', async (_name, patches) => {
    const d = deps(patches);
    await expect(carryApprovalAcrossCatchUp(input, d)).resolves.toBe(false);
    expect(d.carry).not.toHaveBeenCalled();
  });

  it('waits until the forge names the pushed head', async () => {
    const d = deps({ [FROM]: 'p1', [TO]: 'p1' }, [FROM, FROM, TO]);
    const result = carryApprovalAcrossCatchUp(input, d);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toBe(true);
    expect(d.readHead).toHaveBeenCalledTimes(3);
  });

  it('gives up when the forge never names it, and never approves another head', async () => {
    const d = deps({ [FROM]: 'p1', [TO]: 'p1' }, [FROM]);
    const result = carryApprovalAcrossCatchUp(input, d);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(result).resolves.toBe(false);
    expect(d.carry).not.toHaveBeenCalled();
  });

  it('answers false when git fails', async () => {
    const d = { ...deps({}), git: vi.fn(async () => { throw new Error('fetch failed'); }) };
    await expect(carryApprovalAcrossCatchUp(input, d)).resolves.toBe(false);
  });
});
