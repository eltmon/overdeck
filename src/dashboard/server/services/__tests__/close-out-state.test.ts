/** PAN-7452: when a merged issue closes, as the dashboard gets it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({ readCloseOutSettings: vi.fn() }));
vi.mock('../../../../lib/cloister/close-out-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/close-out-settings.js')>()),
  readCloseOutSettings: mocks.readCloseOutSettings,
}));
vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker-utils.js')>()),
  resolveGitHubIssue: (issueId: string) => ({ isGitHub: issueId.startsWith('PAN-') }),
}));

import { noteCloseOutOutlook, type CloseOutOutlook } from '../../../../lib/cloister/close-out-outlook.js';
import { addCloseOut, closeOutOf, type CloseOutFacts } from '../close-out-state.js';

const MERGED: DerivedIssueState = { issueId: 'PAN-1', state: 'merged' };
const SCHEDULED: CloseOutOutlook = { status: 'scheduled', since: '2026-12-26T10:00:00.000Z' };
const HELD: CloseOutOutlook = { status: 'held', reason: 'short', details: 'full', needsYou: true };
const of = (facts: Partial<CloseOutFacts> = {}, state: Partial<DerivedIssueState> = {}) => closeOutOf({ ...MERGED, ...state }, {
  issue: { open: true, labels: ['verifying-on-main'] }, isGitHub: true, auto: true, delayMinutes: 60, outlook: SCHEDULED, ...facts,
});

describe('closeOutOf', () => {
  it('says nothing of an issue that is not merged, or closed, or unknown, or closed out by Overdeck', () => {
    expect(of({}, { state: 'ready' })).toBeUndefined();
    expect(of({ issue: null })).toBeUndefined();
    expect(of({ issue: { open: false, labels: ['verifying-on-main'] } })).toBeUndefined();
    expect(of({ isGitHub: false }, { ticket: { tracker: 'jira', closedOut: true } })).toBeUndefined();
  });

  it('leaves an issue that is not on GitHub to a person', () => {
    expect(of({ isGitHub: false }, { ticket: { tracker: 'jira', closedOut: false } }))
      .toEqual({ status: 'manual', details: 'Automatic close-out works only for GitHub issues.' });
  });

  it.each([[{ auto: false }], [{ delayMinutes: '60' }], [{ delayMinutes: -1 }], [{ delayMinutes: Number.NaN }]])('leaves it to a person with the settings %j', (settings) => {
    expect(of(settings)).toEqual({ status: 'manual', details: 'Automatic close-out is off in Settings.' });
  });

  it('says nothing without the label or without an outlook', () => {
    expect(of({ issue: { open: true, labels: [] } })).toBeUndefined();
    expect(of({ outlook: null })).toBeUndefined();
  });

  it('adds the delay as it is now to the start of the delay', () => {
    expect(of()).toEqual({ status: 'scheduled', closesAt: '2026-12-26T11:00:00.000Z' });
    expect(of({ delayMinutes: 90 })).toEqual({ status: 'scheduled', closesAt: '2026-12-26T11:30:00.000Z' });
  });

  it('gives why an issue is not live, or held', () => {
    expect(of({ outlook: { status: 'not-live', details: 'old build' } })).toEqual({ status: 'not-live', details: 'old build' });
    expect(of({ outlook: HELD })).toEqual({ status: 'held', reason: 'short', details: 'full', needsYou: true });
    expect(of({ outlook: { ...HELD, needsYou: false } })).toEqual({ status: 'held', reason: 'short', details: 'full' });
  });

  it('needs nobody while an agent works on the issue', () => {
    expect(of({ outlook: HELD }, { agentLive: true })).toEqual({ status: 'held', reason: 'short', details: 'full' });
  });
});

describe('addCloseOut', () => {
  const issues = { 'PAN-1': { open: true, labels: ['Verifying-On-Main'] }, 'PAN-2': { open: true, labels: [] } };
  beforeEach(() => {
    mocks.readCloseOutSettings.mockReset().mockResolvedValue({ auto: { value: true }, auto_delay_minutes: { value: 60 } });
    noteCloseOutOutlook('PAN-1', SCHEDULED);
  });
  afterEach(() => noteCloseOutOutlook('PAN-1', null));

  it('reads the settings once for a batch, and not at all without a merged issue', async () => {
    const working: DerivedIssueState = { issueId: 'PAN-2', state: 'working' };
    const states = new Map([['PAN-2', working]]);
    expect(await addCloseOut(states, issues)).toBe(states);
    expect(mocks.readCloseOutSettings).not.toHaveBeenCalled();

    const added = await addCloseOut(new Map([['PAN-1', MERGED], ['PAN-2', working], ['PAN-3', { issueId: 'PAN-3', state: 'merged' }]]), issues);
    expect(mocks.readCloseOutSettings).toHaveBeenCalledTimes(1);
    expect([...added.values()]).toEqual([
      { ...MERGED, closeOut: { status: 'scheduled', closesAt: '2026-12-26T11:00:00.000Z' } }, working, { issueId: 'PAN-3', state: 'merged' },
    ]);
  });

  it('keeps the states as they are when the settings cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    mocks.readCloseOutSettings.mockRejectedValue(new Error('no file'));
    expect([...(await addCloseOut(new Map([['PAN-1', MERGED]]), issues)).values()]).toEqual([MERGED]);
  });
});
