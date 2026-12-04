import { describe, expect, it } from 'vitest';
import { resumeOfferSummary } from '../resumeOfferSummary';

describe('resumeOfferSummary', () => {
  it.each([null, undefined, 'x', {}])('returns null for %p', (raw) => {
    expect(resumeOfferSummary(raw)).toBeNull();
  });

  it('returns null for an empty offer with no run', () => {
    expect(resumeOfferSummary({ conversations: [], agents: [], run: null })).toBeNull();
  });

  it('returns null for an empty offer with a done run', () => {
    expect(resumeOfferSummary({
      conversations: [],
      agents: [],
      run: { state: 'done', startedAt: '2026-12-04T00:00:00.000Z', finishedAt: '2026-12-04T00:01:00.000Z', current: null, waitingForPressure: false, results: [] },
    })).toBeNull();
  });

  it('counts conversations plus agents as offered', () => {
    const summary = resumeOfferSummary({
      conversations: [{ name: 'c1', title: null }, { name: 'c2', title: null }, { name: 'c3', title: null }, { name: 'c4', title: null }],
      agents: [{ id: 'a1', issueId: null, label: 'a1' }],
      run: null,
    });
    expect(summary?.offered).toBe(5);
    expect(summary?.running).toBeNull();
  });

  it('counts conversations only when agents is missing', () => {
    const summary = resumeOfferSummary({
      conversations: [{ name: 'c1', title: null }, { name: 'c2', title: null }],
      run: null,
    });
    expect(summary?.offered).toBe(2);
  });

  it('returns running progress for a running snapshot even with 0 offered', () => {
    const summary = resumeOfferSummary({
      conversations: [],
      agents: [],
      run: {
        state: 'running',
        startedAt: '2026-12-04T00:00:00.000Z',
        finishedAt: null,
        current: 'c1',
        waitingForPressure: true,
        results: [
          { name: 'c1', outcome: 'resumed' },
          { name: 'c2', outcome: 'resumed' },
        ],
        conversations: [{ name: 'c1', title: null }, { name: 'c2', title: null }],
        agents: [{ id: 'a1', issueId: null, label: 'a1' }],
      },
    });
    expect(summary?.running).toEqual({ finished: 2, total: 3, waitingForPressure: true });
    expect(summary?.offered).toBe(0);
  });

  it('defaults cause to backend-restart when missing', () => {
    const summary = resumeOfferSummary({
      conversations: [{ name: 'c1', title: null }],
      agents: [],
      run: null,
    });
    expect(summary?.cause).toBe('backend-restart');
  });

  it('preserves an explicit cause', () => {
    const summary = resumeOfferSummary({
      conversations: [{ name: 'c1', title: null }],
      agents: [],
      cause: 'reboot',
      run: null,
    });
    expect(summary?.cause).toBe('reboot');
  });

  it('defaults lostAt to null when missing', () => {
    const summary = resumeOfferSummary({
      conversations: [{ name: 'c1', title: null }],
      agents: [],
      run: null,
    });
    expect(summary?.lostAt).toBeNull();
  });
});
