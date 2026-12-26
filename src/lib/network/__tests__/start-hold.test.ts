import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  adoptStartHoldFromParent, beginStartHold, heldAtStart, heldStart, heldStartPass, isStartHeld, onStartHoldReleased,
  releaseStartHold, resetStartHoldForTests, runUnlessHeld, setReportedHeldItems, START_HOLD_ENV, startHoldForChild,
} from '../start-hold.js';

const agent = { kind: 'agent', id: 'agent-pan-1', label: 'Work agent for PAN-1', issueId: 'PAN-1' } as const;
const download = { kind: 'download', id: 'herdr', label: 'Install Herdr', issueId: null } as const;

beforeEach(resetStartHoldForTests);

describe('a normal start', () => {
  it('holds nothing', () => {
    const run = vi.fn();
    expect(heldAtStart(agent)).toBe(false);
    runUnlessHeld(download, run);
    expect(run).toHaveBeenCalledOnce();
    expect(heldStart()).toBeNull();
    expect(releaseStartHold()).toBeNull();
  });
});

describe('a start in low-data mode', () => {
  beforeEach(() => beginStartHold('iPhone hotspot', 1_000));

  it('holds what began before it, and lets later work run', () => {
    expect(heldAtStart(agent, 999)).toBe(true);
    expect(heldAtStart({ ...agent, id: 'agent-pan-2' }, 1_001)).toBe(false);
    expect(heldStart()).toEqual({ since: 1_000, reason: 'iPhone hotspot', items: [agent] });
  });

  it('releases everything exactly once', () => {
    const run = vi.fn();
    const released = vi.fn();
    onStartHoldReleased(released);
    runUnlessHeld(download, run);
    heldAtStart(agent);
    expect(run).not.toHaveBeenCalled();

    expect(releaseStartHold()?.items).toEqual([download, agent]);
    expect(releaseStartHold()).toBeNull();

    expect(run).toHaveBeenCalledOnce();
    expect(released).toHaveBeenCalledOnce();
    expect(heldAtStart(agent, 0)).toBe(false);
  });

  it('drops what a later patrol no longer asks about, and keeps what waits for its one run', async () => {
    runUnlessHeld(download, () => undefined);
    await heldStartPass(async () => { heldAtStart(agent); });
    expect(heldStart()?.items).toEqual([download, agent]);
    await heldStartPass(async () => undefined);
    expect(heldStart()?.items).toEqual([download]);
  });

  it('lists what the Deacon reported, without repeating an item', () => {
    heldAtStart(agent);
    setReportedHeldItems([agent, { ...agent, id: 'agent-pan-3' }]);
    expect(heldStart()?.items.map(({ id }) => id)).toEqual(['agent-pan-1', 'agent-pan-3']);
  });

  it('a Deacon forked while it holds takes it over; one forked after the release does not', () => {
    const passed = startHoldForChild();
    releaseStartHold();
    expect(startHoldForChild()).toBeUndefined();

    resetStartHoldForTests();
    const env: NodeJS.ProcessEnv = { [START_HOLD_ENV]: passed };
    adoptStartHoldFromParent(env);
    expect(env).toEqual({});
    expect(heldStart()).toEqual({ since: 1_000, reason: 'iPhone hotspot', items: [] });

    resetStartHoldForTests();
    adoptStartHoldFromParent({});
    expect(isStartHeld()).toBe(false);
  });
});
