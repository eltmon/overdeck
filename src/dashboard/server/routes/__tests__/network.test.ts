import { beforeEach, describe, expect, it, vi } from 'vitest';

import { serverGitHubBudget, startServerGitHubBudget } from '../../../../lib/github-quota/budget-link.js';
import { noteUnreachable, OPEN_AFTER, resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { beginStartHold, heldAtStart, resetStartHoldForTests } from '../../../../lib/network/start-hold.js';

vi.mock('../../services/github-state-service.js', () => ({ gitHubReaderStatus: () => null }));

const { networkStatus, resumeHeld } = await import('../network.js');

beforeEach(() => {
  resetBreakersForTests(() => 0.5);
  resetDataModeForTests();
  resetStartHoldForTests();
});

describe('GET /api/network/status', () => {
  it('says nothing is wrong on a normal link', () => {
    expect(networkStatus()).toEqual({ dataMode: { setting: 'normal', low: false, reason: null }, outages: [], gitHub: null, held: null, gitHubStart: null, gitHubHour: null });
  });

  it('names the hosts that do not answer, and why data is spared', () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    for (let failure = 0; failure < OPEN_AFTER; failure += 1) noteUnreachable('api.linear.app', 1_000);
    noteUnreachable('rally1.rallydev.com', 1_000);
    expect(networkStatus()).toMatchObject({
      dataMode: { low: true, reason: 'iPhone hotspot' },
      outages: [{ host: 'api.linear.app', since: 1_000, retryAt: 16_000 }],
    });
  });
});

describe('the start in GET /api/network/status (PAN-7438)', () => {
  it('has the numbers so far, and none in a peer dashboard', () => {
    startServerGitHubBudget({ isPeerDashboard: true });
    expect(networkStatus().gitHubStart).toBeNull();
    const stop = startServerGitHubBudget({ isPeerDashboard: false, startedAt: Date.now() });
    try {
      serverGitHubBudget()!.enter({ id: '1-1', caller: 'pr-facts', class: 'write', from: 'server' });
      expect(networkStatus().gitHubStart).toMatchObject({ endedAt: null, automatic: 0, writes: 1, otherCommands: null });
      expect(networkStatus().gitHubHour).toBeNull();
    } finally {
      stop();
    }
  });

  it('has the looks of the hour once the start is over (PAN-7648)', () => {
    const stop = startServerGitHubBudget({ isPeerDashboard: false, startedAt: Date.now() - 6 * 60_000 });
    try {
      serverGitHubBudget()!.enter({ id: '1-1', caller: 'pr-facts', class: 'background', from: 'server' });
      expect(networkStatus().gitHubHour).toMatchObject({ endedAt: null, wanted: 1, refused: 0 });
    } finally {
      stop();
    }
  });
});

describe('POST /api/network/resume-held', () => {
  it('releases what a start held once, and refuses when nothing is held', () => {
    const item = { kind: 'agent', id: 'agent-pan-1', label: 'Work agent for PAN-1', issueId: 'PAN-1' } as const;
    beginStartHold('iPhone hotspot', 1_000);
    heldAtStart(item);
    expect(networkStatus().held).toEqual({ since: 1_000, reason: 'iPhone hotspot', items: [item] });
    expect(resumeHeld()).toEqual({ status: 202, body: { resumed: true, items: [item] } });
    expect(networkStatus().held).toBeNull();
    expect(resumeHeld()).toMatchObject({ status: 409, body: { code: 'nothing-held' } });
  });
});
