import { afterEach, describe, expect, it, vi } from 'vitest';

import { tellFlywheelOfRepeatedBlocker } from '../review-not-converging-notice.js';

const repeated = [{ heading: '[correctness] It repeats — `src/a.ts:3`', runId: 'agent-pan-1-review-aaaaaaaa' }];
const deps = (outcome: 'appended' | 'duplicate' | 'failed', running = true) => ({
  emitOnce: vi.fn(async () => outcome), flywheelRunning: vi.fn(async () => running), tellFlywheel: vi.fn(async () => {}),
});

afterEach(() => vi.restoreAllMocks());

describe('tellFlywheelOfRepeatedBlocker (PAN-7298)', () => {
  it('sends one line that names the blocker, once per verdict', async () => {
    const first = deps('appended');
    await tellFlywheelOfRepeatedBlocker('PAN-1', repeated, 'review-feedback:pan-1:abc', first);
    expect(first.emitOnce).toHaveBeenCalledWith(expect.objectContaining({ id: 'review-not-converging:review-feedback:pan-1:abc', issueId: 'PAN-1', audience: 'timeline' }));
    expect(first.tellFlywheel).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\[Overdeck\] PAN-1: the review found the same blocker again.*src\/a\.ts:3/));

    const again = deps('duplicate');
    await tellFlywheelOfRepeatedBlocker('PAN-1', repeated, 'review-feedback:pan-1:abc', again);
    expect(again.tellFlywheel).not.toHaveBeenCalled();
  });

  it('writes the entry only when no Flywheel runs, and never throws', async () => {
    const idle = deps('appended', false);
    await tellFlywheelOfRepeatedBlocker('PAN-1', repeated, undefined, idle);
    expect(idle.tellFlywheel).not.toHaveBeenCalled();

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { ...deps('failed'), tellFlywheel: vi.fn(async () => { throw new Error('pane gone'); }) };
    await expect(tellFlywheelOfRepeatedBlocker('PAN-1', repeated, 'k', broken)).resolves.toBeUndefined();
    expect(broken.tellFlywheel).toHaveBeenCalled();
  });
});
