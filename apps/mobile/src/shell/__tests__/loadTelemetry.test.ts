import { describe, expect, it, vi } from 'vitest';

import { installLoadTelemetry, type LoadTelemetryDeps } from '../loadTelemetry';

type ConnectionSnapshot = { hasSnapshot: boolean; liveSnapshot: boolean; cachedIssuesStripped: boolean };

function setup(overrides: Partial<LoadTelemetryDeps> = {}) {
  let nowMs = 0;
  let envId: string | null = 'env-a';
  let firstLinkOpenedAtMs: number | null = null;
  let route: 'direct' | 'relay' | 'unknown' = 'direct';
  let counts = { issues: 0, active: 0 };
  let listener: ((s: ConnectionSnapshot) => void) | null = null;
  const report = vi.fn();
  const log = vi.fn();

  const deps: LoadTelemetryDeps = {
    currentEnvironmentId: () => envId,
    subscribeConnection: (l) => {
      listener = l;
      return () => {
        listener = null;
      };
    },
    counts: () => counts,
    firstLinkOpenedAt: () => firstLinkOpenedAtMs,
    route: () => route,
    report,
    now: () => nowMs,
    log,
    ...overrides,
  };

  const uninstall = installLoadTelemetry(deps);

  return {
    uninstall,
    report,
    log,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setEnvId: (id: string | null) => {
      envId = id;
    },
    setFirstLinkOpenedAt: (ms: number | null) => {
      firstLinkOpenedAtMs = ms;
    },
    setRoute: (r: 'direct' | 'relay' | 'unknown') => {
      route = r;
    },
    setCounts: (c: { issues: number; active: number }) => {
      counts = c;
    },
    emit: (s: ConnectionSnapshot) => listener?.(s),
    isSubscribed: () => listener !== null,
  };
}

describe('installLoadTelemetry (PAN-6156 FR-3)', () => {
  it('reports cache_stripped once for a stripped cache', () => {
    const { report, emit, setNow } = setup();
    setNow(2_500);

    emit({ hasSnapshot: true, liveSnapshot: false, cachedIssuesStripped: true });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ source: 'cache_stripped', wait: '1s-4s' }));

    emit({ hasSnapshot: true, liveSnapshot: false, cachedIssuesStripped: true });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('reports cache (not cache_stripped) for a non-stripped cache', () => {
    const { report, emit, setNow } = setup();
    setNow(500);
    emit({ hasSnapshot: true, liveSnapshot: false, cachedIssuesStripped: false });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ source: 'cache', wait: 'under_1s' }));
  });

  it('reports live once with the wait measured from the first link open', () => {
    const { report, emit, setNow, setFirstLinkOpenedAt } = setup();
    setFirstLinkOpenedAt(5_000);
    setNow(17_000);

    emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: false });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ source: 'live', wait: '10s-19s' }));

    emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: false });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("the live event's wait bucket is computed from firstLinkOpenedAt (12 s after the link open returns 10s-19s)", () => {
    const { report, emit, setNow, setFirstLinkOpenedAt } = setup();
    setFirstLinkOpenedAt(1_000);
    setNow(13_000);
    emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: false });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ wait: '10s-19s' }));
  });

  it('sends exactly two events for a stripped cache then a live snapshot: cache_stripped then live', () => {
    const { report, emit, setNow, setFirstLinkOpenedAt } = setup();
    setNow(2_000);
    emit({ hasSnapshot: true, liveSnapshot: false, cachedIssuesStripped: true });

    setFirstLinkOpenedAt(1_000);
    setNow(13_000);
    emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: true });

    expect(report).toHaveBeenCalledTimes(2);
    expect((report.mock.calls[0]?.[0] as { source: string }).source).toBe('cache_stripped');
    expect((report.mock.calls[1]?.[0] as { source: string }).source).toBe('live');
  });

  it('does not report when no machine is open', () => {
    const { report, emit, setEnvId } = setup();
    setEnvId(null);
    emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: false });
    expect(report).not.toHaveBeenCalled();
  });

  it('logs the raw counts and milliseconds, never sending them to report', () => {
    const { report, log, emit, setNow, setCounts, setRoute } = setup();
    setCounts({ issues: 5_432, active: 12 });
    setRoute('relay');
    setNow(1_500);

    emit({ hasSnapshot: true, liveSnapshot: false, cachedIssuesStripped: false });

    expect(log).toHaveBeenCalledWith('snapshot cache: 5432 issues, 12 active, after 1500 ms over relay');
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ issue_count: '1000+', active_issue_count: '10-99', route: 'relay' }));
  });

  it('a report function that throws does not stop the live event from being sent', () => {
    const throwingReport = vi.fn(() => {
      throw new Error('telemetry blew up');
    });
    const { emit, setNow, setFirstLinkOpenedAt } = setup({ report: throwingReport });

    setNow(1_000);
    expect(() => emit({ hasSnapshot: true, liveSnapshot: false, cachedIssuesStripped: false })).not.toThrow();

    setFirstLinkOpenedAt(0);
    setNow(2_000);
    expect(() => emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: false })).not.toThrow();

    expect(throwingReport).toHaveBeenCalledTimes(2);
  });

  it('stops reporting once uninstalled', () => {
    const { report, emit, uninstall, isSubscribed } = setup();
    uninstall();
    expect(isSubscribed()).toBe(false);
    emit({ hasSnapshot: true, liveSnapshot: true, cachedIssuesStripped: false });
    expect(report).not.toHaveBeenCalled();
  });
});
