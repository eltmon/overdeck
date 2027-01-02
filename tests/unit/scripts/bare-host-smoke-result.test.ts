import { describe, expect, it } from 'vitest';
import { decideIdle, renderLines, summarizeSpawns, watchNotice } from '../../../scripts/bare-host-smoke/result.mjs';

type Rec = { t: number; event: string; program: string; error?: string; shell?: boolean };

function rec(t: number, program: string, opts: Partial<Rec> = {}): Rec {
  return { t, event: 'spawn', program, ...opts };
}

function window(n: number, from: number, to: number, tree: { start: { procs: number; tasks: number }; end: { procs: number; tasks: number } } | null = null) {
  return { new: n, from, to, tree };
}

const linuxArgs = (overrides: Record<string, unknown> = {}) => ({
  os: 'linux',
  budget: 30,
  booted: true,
  stayedUp: true,
  records: [] as Rec[],
  pathEntries: 6,
  injectedSpawnerMs: null,
  ...overrides,
});

describe('decideIdle (Linux pid-net, min-of-N)', () => {
  it('one +65 burst in one baseline window leaves the Linux net unchanged', () => {
    const r = decideIdle(linuxArgs({
      baselineWindows: [7, 72, 6],
      idleWindows: [window(13, 0, 30000), window(12, 30000, 60000), window(14, 60000, 90000)],
    }));
    expect(r.net).toBe(6);
    expect(r.pass).toBe(true);
  });

  it('one +65 burst in one idle window leaves the Linux net unchanged', () => {
    const r = decideIdle(linuxArgs({
      baselineWindows: [7, 8, 6],
      idleWindows: [window(13, 0, 30000), window(77, 30000, 60000), window(12, 60000, 90000)],
    }));
    expect(r.net).toBe(6);
    expect(r.pass).toBe(true);
  });

  it('a burst on each side at once leaves the Linux net unchanged', () => {
    const r = decideIdle(linuxArgs({
      baselineWindows: [7, 72, 6],
      idleWindows: [window(13, 0, 30000), window(77, 30000, 60000), window(12, 60000, 90000)],
    }));
    expect(r.net).toBe(6);
    expect(r.pass).toBe(true);
  });

  it('5 windows absorb a burst even with 2 structurally elevated windows (real linux-08 shape, PAN-5361 review)', () => {
    // Real shape from calibration run 43741946470, rep linux-08: windows 1
    // and 3 are structurally elevated (the dashboard's own always-elevated
    // post-boot probe/periodic check windows, never the minimum); windows 2
    // and 4 carry the dashboard's steady idle cost (this calibration row
    // predates the Herdr-era high readings, PAN-5836). A +65 burst on
    // window 0 must still land within budget through the next-lowest window.
    const baselineWindows = [7, 37, 11, 9, 86];
    const idleWindows = [window(18, 0, 30000), window(125, 30000, 60000), window(29, 60000, 90000), window(322, 90000, 120000), window(26, 120000, 150000)];
    const clean = decideIdle(linuxArgs({ baselineWindows, idleWindows }));
    expect(clean.decidingWindow).toBe(0);
    expect(clean.pass).toBe(true);

    const burstedIdle = [window(18 + 65, 0, 30000), idleWindows[1], idleWindows[2], idleWindows[3], idleWindows[4]];
    const bursted = decideIdle(linuxArgs({ baselineWindows, idleWindows: burstedIdle }));
    expect(bursted.decidingWindow).toBe(4);
    expect(bursted.net).toBe(19);
    expect(bursted.pass).toBe(true);
  });

  it('a steady +40 in every idle window fails pid-net', () => {
    const r = decideIdle(linuxArgs({
      baselineWindows: [6, 6, 6],
      idleWindows: [window(46, 0, 30000), window(46, 30000, 60000), window(46, 60000, 90000)],
    }));
    expect(r.rule).toBe('pid-net');
    expect(r.value).toBe(40);
    expect(r.pass).toBe(false);
  });

  it('matches result-module.ac2: idle [47,46,48] baseline [7,8,6] -> value 40, pass false', () => {
    const r = decideIdle(linuxArgs({
      baselineWindows: [7, 8, 6],
      idleWindows: [window(47, 0, 30000), window(46, 30000, 60000), window(48, 60000, 90000)],
    }));
    expect(r.rule).toBe('pid-net');
    expect(r.value).toBe(40);
    expect(r.pass).toBe(false);
  });

  it('a burst on the unique minimum window moves the net by at most the window spread', () => {
    const base = { baselineWindows: [6, 8, 10] };
    const a = decideIdle(linuxArgs({ ...base, idleWindows: [window(36, 0, 30000), window(37, 30000, 60000), window(38, 60000, 90000)] }));
    expect(a.net).toBe(30);
    const b = decideIdle(linuxArgs({ ...base, idleWindows: [window(101, 0, 30000), window(37, 30000, 60000), window(38, 60000, 90000)] }));
    expect(b.net).toBe(31);
  });
});

describe('decideIdle (macOS traced-cost, unchanged)', () => {
  it('darwin with one window per side keeps traced-cost and the single-window net', () => {
    const records: Rec[] = [
      ...Array.from({ length: 20 }, (_, i) => rec(1000 + i, 'claude')),
      rec(1010, 'tmux', { event: 'error', error: 'ENOENT' }),
    ];
    const r = decideIdle({
      os: 'darwin',
      budget: 30,
      booted: true,
      stayedUp: true,
      baselineWindows: [8],
      idleWindows: [window(25, 0, 2000)],
      records,
      pathEntries: 6,
      injectedSpawnerMs: null,
    });
    expect(r.rule).toBe('traced-cost');
    // 21 counted calls (the error record also counts as a call) + 5 * 1 spawnError = 26.
    expect(r.spawns?.count).toBe(21);
    expect(r.spawns?.spawnErrors).toBe(1);
    expect(r.spawns?.cost).toBe(26);
    expect(r.net).toBe(25 - 8);
    expect(r.value).toBe(r.spawns?.cost ?? null);
  });
});

describe('decideIdle darwin traced span (PAN-5763)', () => {
  const base = {
    os: 'darwin' as const,
    budget: 30,
    booted: true,
    stayedUp: true,
    baselineWindows: [8],
    pathEntries: 6,
    injectedSpawnerMs: null,
  };

  it('caps the traced span at windowSecs when the measured end is later', () => {
    const records: Rec[] = [rec(0, 'node'), rec(15000, 'node'), rec(30000, 'node')];
    const r = decideIdle({ ...base, idleWindows: [window(25, 0, 30050)], records, windowSecs: 30 });
    expect(r.spawns?.count).toBe(2);
    expect(r.idleWindows[0].to).toBe(30050);
    expect((r.idleWindows[0] as { tracedTo?: number }).tracedTo).toBe(30000);
  });

  it('counts a record 1 ms before the cap', () => {
    const records: Rec[] = [rec(0, 'node'), rec(29999, 'node')];
    const r = decideIdle({ ...base, idleWindows: [window(25, 0, 30050)], records, windowSecs: 30 });
    expect(r.spawns?.count).toBe(2);
  });

  it('keeps a shorter measured window as is', () => {
    const records: Rec[] = [
      ...Array.from({ length: 20 }, (_, i) => rec(1000 + i, 'claude')),
      rec(1010, 'tmux', { event: 'error', error: 'ENOENT' }),
    ];
    const withoutWindowSecs = decideIdle({ ...base, idleWindows: [window(25, 0, 2000)], records });
    expect(withoutWindowSecs.spawns?.count).toBe(21);
    const withWindowSecs = decideIdle({ ...base, idleWindows: [window(25, 0, 2000)], records, windowSecs: 30 });
    expect(withWindowSecs.spawns?.count).toBe(21);
  });
});

describe('mergeTop (via decideIdle)', () => {
  it('reports the program with the highest total across windows, even when no single window ranks it in its own top 10', () => {
    const windowBounds = [[0, 30000], [30000, 60000]];
    const records: Rec[] = [];
    windowBounds.forEach(([from], w) => {
      for (let i = 0; i < 9; i += 1) records.push(rec(from + i, 'worker'));
      for (let p = 0; p < 10; p += 1) {
        for (let i = 0; i < 10; i += 1) records.push(rec(from + 100 + i, `w${w}-prog${p}`));
      }
    });
    const r = decideIdle(linuxArgs({
      baselineWindows: [6, 6],
      idleWindows: windowBounds.map(([from, to]) => window(19, from, to)),
      records,
    }));
    expect(r.spawns?.top[0]).toMatchObject({ program: 'worker', count: 18 });
  });
});

describe('summarizeSpawns', () => {
  it('weighs shell calls 2 in pids but leaves cost unchanged', () => {
    const records: Rec[] = [rec(10, 'npm', { shell: true }), rec(11, 'npx', { shell: true }), rec(12, 'node')];
    const s = summarizeSpawns(records, { from: 0, to: 100, pathEntries: 6 });
    expect(s.count).toBe(3);
    expect(s.pids).toBe(5);
    expect(s.cost).toBe(3);
  });

  it('half-open Linux bounds put a record at to_k into window k+1 only', () => {
    const records: Rec[] = [rec(30000, 'node')];
    const w0 = summarizeSpawns(records, { from: 0, to: 30000, pathEntries: 6 });
    const w1 = summarizeSpawns(records, { from: 30000, to: 60000, pathEntries: 6 });
    expect(w0.count).toBe(0);
    expect(w1.count).toBe(1);
  });
});

describe('FR-6 attribution', () => {
  it('attribution names the dashboard tree for a steady traced spawner (60 direct calls)', () => {
    const records: Rec[] = Array.from({ length: 60 }, (_, i) => rec(i * 400, 'true'));
    const r = decideIdle(linuxArgs({
      baselineWindows: [6, 6, 6],
      idleWindows: [window(66, 0, 30000), window(70, 30000, 60000), window(72, 60000, 90000)],
      records,
    }));
    expect(r.attribution?.tracedPids).toBe(60);
    expect(r.attribution?.excess).toBe(60);
    expect(r.attribution?.source).toBe('dashboard-tree');
  });

  it('attribution reports unattributed for a host burst with the standard 6 calls, excess 38 (result-module.ac4)', () => {
    const records: Rec[] = Array.from({ length: 6 }, (_, i) => rec(i * 1000, 'node'));
    const r = decideIdle(linuxArgs({
      baselineWindows: [6, 6, 6],
      idleWindows: [window(44, 0, 30000), window(50, 30000, 60000), window(52, 60000, 90000)],
      records,
    }));
    expect(r.attribution?.tracedPids).toBe(6);
    expect(r.attribution?.excess).toBe(38);
    expect(r.attribution?.source).toBe('unattributed');
  });

  it('a traced child alive at the end snapshot is not counted twice', () => {
    const records: Rec[] = Array.from({ length: 10 }, (_, i) => rec(i * 1000, 'node'));
    const r = decideIdle(linuxArgs({
      baselineWindows: [6, 6, 6],
      idleWindows: [
        window(46, 0, 30000, { start: { procs: 3, tasks: 20 }, end: { procs: 3, tasks: 30 } }),
        window(50, 30000, 60000),
        window(52, 60000, 90000),
      ],
      records,
    }));
    expect(r.attribution?.tracedPids).toBe(10);
    expect(r.attribution?.growth).toBe(10);
    expect(r.attribution?.attributed).toBe(10);
    expect(r.attribution?.excess).toBe(40);
    expect(r.attribution?.source).toBe('unattributed');
  });
});

describe('PAN-5836 calibration replay', () => {
  it.each([
    { run: '46826927369', baselineWindows: [9, 6, 6, 8, 8], idleWindows: [window(42, 0, 30000), window(129, 30000, 60000), window(39, 60000, 90000), window(360, 90000, 120000), window(37, 120000, 150000)], net: 31 },
    { run: '46821977611', baselineWindows: [7, 8, 11, 7, 6], idleWindows: [window(49, 0, 30000), window(128, 30000, 60000), window(39, 60000, 90000), window(360, 90000, 120000), window(36, 120000, 150000)], net: 30 },
    { run: '46817200492', baselineWindows: [9, 8, 5, 16, 30], idleWindows: [window(95, 0, 30000), window(128, 30000, 60000), window(44, 60000, 90000), window(361, 90000, 120000), window(34, 120000, 150000)], net: 29 },
  ])('high-mode main run $run passes at budget 50 (net $net)', ({ baselineWindows, idleWindows, net }) => {
    const r = decideIdle(linuxArgs({ budget: 50, baselineWindows, idleWindows }));
    expect(r.value).toBe(net);
    expect(r.pass).toBe(true);
  });

  it('a single burst on the lowest high-mode idle window still passes at budget 50 (run 46805842362)', () => {
    const baselineWindows = [9, 7, 7, 7, 7];
    const idleWindows = [window(49, 0, 30000), window(128, 30000, 60000), window(45, 60000, 90000), window(360, 90000, 120000), window(36 + 65, 120000, 150000)];
    const r = decideIdle(linuxArgs({ budget: 50, baselineWindows, idleWindows }));
    expect(r.value).toBe(38);
    expect(r.pass).toBe(true);
  });

  it.each([
    { run: '46535702260', baselineWindows: [9, 7, 7, 13, 13], idleWindows: [window(69, 0, 30000), window(181, 30000, 60000), window(96, 60000, 90000), window(412, 90000, 120000), window(88, 120000, 150000)], net: 62 },
    { run: '46532772703', baselineWindows: [85, 7, 14, 6, 6], idleWindows: [window(100, 0, 30000), window(181, 30000, 60000), window(92, 60000, 90000), window(419, 90000, 120000), window(89, 120000, 150000)], net: 83 },
    { run: 'linux-500-a', baselineWindows: [7, 8, 8, 83, 10], idleWindows: [window(73, 0, 30000), window(181, 30000, 60000), window(89, 60000, 90000), window(387, 90000, 120000), window(84, 120000, 150000)], net: 66 },
  ])('canary run $run fails at budget 50 (net $net)', ({ baselineWindows, idleWindows, net }) => {
    const r = decideIdle(linuxArgs({ budget: 50, baselineWindows, idleWindows }));
    expect(r.value).toBe(net);
    expect(r.pass).toBe(false);
  });
});

describe('PAN-5836 watchNotice', () => {
  it('a passing Linux pid-net above the watch line returns the GitHub warning annotation', () => {
    const idle = { rule: 'pid-net' as const, pass: true, value: 41, budget: 50 };
    const notice = watchNotice(idle, 40);
    expect(notice).toMatch(/^::warning title=bare-host idle near budget::/);
    expect(notice).toContain('41');
  });

  it('a passing Linux pid-net at the watch line returns null', () => {
    const idle = { rule: 'pid-net' as const, pass: true, value: 40, budget: 50 };
    expect(watchNotice(idle, 40)).toBeNull();
  });

  it('a failed Linux pid-net returns null even above the watch line', () => {
    const idle = { rule: 'pid-net' as const, pass: false, value: 51, budget: 50 };
    expect(watchNotice(idle, 40)).toBeNull();
  });

  it('the macOS traced-cost rule returns null', () => {
    const idle = { rule: 'traced-cost' as const, pass: true, value: 41, budget: 50 };
    expect(watchNotice(idle, 40)).toBeNull();
  });

  it('no watch line (null) returns null', () => {
    const idle = { rule: 'pid-net' as const, pass: true, value: 41, budget: 50 };
    expect(watchNotice(idle, null)).toBeNull();
  });
});

describe('no idle windows (boot failure or setup error)', () => {
  it('returns spawns null and pass false on linux, and renderLines prints n/a', () => {
    const r = decideIdle(linuxArgs({ baselineWindows: [7, 8, 6], idleWindows: [] }));
    expect(r.spawns).toBeNull();
    expect(r.idleNew).toBeNull();
    expect(r.net).toBeNull();
    expect(r.value).toBeNull();
    expect(r.decidingWindow).toBeNull();
    expect(r.attribution).toBeNull();
    expect(r.pass).toBe(false);

    const result = {
      os: 'linux',
      subject: '@overdeck/core@0.86.0',
      setupError: null,
      panUp: { rc: 0, healthy: true, forbiddenToolLines: [], pass: true },
      idle: r,
      enoent: { repeats: [], pass: true },
      pass: false,
    };
    expect(() => renderLines(result)).not.toThrow();
    expect(renderLines(result).join('\n')).toContain('n/a');
  });

  it('returns spawns null and pass false on darwin, and renderLines prints n/a', () => {
    const r = decideIdle({
      os: 'darwin',
      budget: 30,
      booted: false,
      stayedUp: false,
      baselineWindows: [8],
      idleWindows: [],
      records: [],
      pathEntries: 6,
      injectedSpawnerMs: null,
    });
    expect(r.spawns).toBeNull();
    expect(r.value).toBeNull();
    expect(r.pass).toBe(false);

    const result = {
      os: 'darwin',
      subject: '@overdeck/core@0.86.0',
      setupError: 'dashboard never answered /api/health',
      panUp: { rc: 0, healthy: true, forbiddenToolLines: [], pass: true },
      idle: r,
      enoent: { repeats: [], pass: true },
      pass: false,
    };
    expect(() => renderLines(result)).not.toThrow();
    expect(renderLines(result).join('\n')).toContain('n/a');
  });
});

describe('the start-up installations line (PAN-8521)', () => {
  const lines = (startInstalls: { state: string; waitedMs: number } | null) =>
    renderLines({
      os: 'darwin',
      subject: 'x',
      setupError: null,
      startInstalls,
      panUp: { pass: true, rc: 0, healthy: true, forbiddenToolLines: [] },
      idle: decideIdle(linuxArgs({ os: 'darwin', baselineWindows: [1], idleWindows: [window(1, 0, 30000)] })),
      enoent: { pass: true, repeats: [] },
      pass: true,
    }).filter((line) => line.includes('installs:'));

  it.each([
    ['ended', 1_234, '  installs: ended after 1.2 s'],
    ['limit', 180_004, '  installs: still at work after 180 s'],
    ['no-report', 3, '  installs: this build does not report them'],
  ])('renders the state %s', (state, waitedMs, line) => {
    expect(lines({ state, waitedMs })).toEqual([line]);
  });

  it('has no line without a value', () => {
    expect(lines(null)).toEqual([]);
  });
});
