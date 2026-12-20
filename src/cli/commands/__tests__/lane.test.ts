/**
 * PAN-4223 WI-8: `pan lane` with an injected fetch, lane resolver, lane cores
 * and fake time. The live dashboard is never called.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateDisplayConfig } from '../../../lib/currency/display-config.js';
import type { WaitOutcome } from '../../../lib/agents/worker/wait.js';
import type { LaneDiskCheck } from '../../../lib/lanes/disk.js';
import {
  laneDiskCheckCommand,
  laneListCommand,
  laneReapCommand,
  laneStartCommand,
  laneWaitCommand,
  MISSING_LANE_PARENT_MESSAGE,
  type LaneCliDeps,
} from '../lane.js';

function diskCheck(overrides: Partial<LaneDiskCheck> = {}): LaneDiskCheck {
  return { path: '/home/u/Projects/lexerra-lanes', bytes: 0, availableBytes: 100 * 1024 ** 3, refusal: null, unregistered: [], ...overrides };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const LAUNCHED = {
  conversation: { id: 42, name: 'brisk-otter', gauntletRun: 'hotel', laneKey: '663', laneRole: 'builder' },
  cwd: '/home/u/Projects/lexerra-lanes/hotel-663',
  branch: 'hotel/663',
  iteration: 1,
  warnings: [],
};

function harness(overrides: Partial<LaneCliDeps> = {}) {
  let now = 0;
  const out: string[] = [];
  const err: string[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    void url;
    void init;
    return json(201, LAUNCHED);
  });
  const deps: LaneCliDeps = {
    fetch: fetchMock,
    apiUrl: () => 'http://localhost:3011',
    env: {},
    readFile: vi.fn(async () => '# brief from file'),
    readStdin: vi.fn(async () => ''),
    resolveLane: vi.fn(async (ref: string) => ({ id: 42, name: ref.replace(/^conv-/, ''), run: 'hotel', key: '663', spawnError: null })),
    waitForLane: vi.fn(async (): Promise<WaitOutcome> => ({ kind: 'timeout' })),
    waitForLaneSet: vi.fn(async () => ({ kind: 'timeout' as const, cursor: '' })),
    reportLane: vi.fn(async () => 'lane hotel/663 report 1: done'),
    checkDisk: vi.fn(async () => diskCheck()),
    now: () => now,
    sleep: vi.fn(async (ms: number) => { now += ms; }),
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    ...overrides,
  };
  return { deps, fetchMock, out, err };
}

function sentBody(fetchMock: ReturnType<typeof harness>['fetchMock'], call = 0): unknown {
  const init = fetchMock.mock.calls[call]?.[1];
  return init?.body ? JSON.parse(String(init.body)) : undefined;
}

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  // Pin OVERDECK_HOME to a config-free temp dir so a developer machine's
  // display.currency never changes the $1.50 cost assertion below (NFR-4).
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'lane-cli-home-'));
  process.env.OVERDECK_HOME = home;
  invalidateDisplayConfig();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  invalidateDisplayConfig();
});

describe('pan lane start', () => {
  it('exits 1 with the D5 message without --parent or $OVERDECK_CONVERSATION', async () => {
    const { deps, fetchMock, err } = harness();
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel' }, deps)).toBe(1);
    expect(err).toEqual([MISSING_LANE_PARENT_MESSAGE]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends $OVERDECK_CONVERSATION as the parent, posts with an Origin, and prints the lane line', async () => {
    const { deps, fetchMock, out } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    const code = await laneStartCommand({ key: '663', role: 'builder', brief: '/b/663.md', run: 'hotel', wait: false }, deps);
    expect(code).toBe(0);
    expect(sentBody(fetchMock)).toEqual({ parent: 'conv-abc', key: '663', role: 'builder', brief: '# brief from file', briefSource: '/b/663.md', run: 'hotel' });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ Origin: 'http://localhost:3011' });
    expect(out).toEqual(['Lane hotel/663 builder i1: conv 42 (brisk-otter) in /home/u/Projects/lexerra-lanes/hotel-663']);
  });

  it('exits 1 when both --brief and --prompt are given', async () => {
    const { deps, fetchMock } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    expect(await laneStartCommand({ key: '663', role: 'builder', brief: '/b.md', prompt: 'go' }, deps)).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prints a 409 error and exits 1', async () => {
    const { deps, err } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    (deps.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(json(409, { error: 'lane hotel/663 builder is live as conversation #7 (x)' }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel' }, deps)).toBe(1);
    expect(err).toEqual(['lane hotel/663 builder is live as conversation #7 (x)']);
  });

  it('posts force: true with --force and prints a 429 cpu-saturated refusal (PAN-4311)', async () => {
    const { deps, fetchMock, err } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel', force: true, wait: false }, deps)).toBe(0);
    expect(sentBody(fetchMock)).toMatchObject({ force: true });

    const refused = 'cpu-saturated: psi-some-avg60 55 is at or above 50; the host is CPU-saturated. Pass --force to launch anyway.';
    (deps.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(json(429, { error: refused }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel' }, deps)).toBe(1);
    expect(sentBody(fetchMock, 1)).not.toHaveProperty('force');
    expect(err).toEqual([refused]);
  });

  it('prints the CPU warning of a launch and exits 0 (PAN-6599)', async () => {
    const { deps, err } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    const warning = 'CPU is saturated (psi-some-avg60 55 ≥ 50) on the machine this lane runs on; the lane may run slowly.';
    (deps.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(json(201, { ...LAUNCHED, warnings: [warning] }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel', wait: false }, deps)).toBe(0);
    expect(err).toEqual([`warning: ${warning}`]);
  });

  it('waits until the lane leaves starting, and exits 1 with the spawn error when it fails to start', async () => {
    const started = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    const fetchStarted = started.deps.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchStarted.mockResolvedValueOnce(json(201, LAUNCHED))
      .mockResolvedValueOnce(json(200, { activity: 'starting' }))
      .mockResolvedValueOnce(json(200, { activity: 'working' }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel' }, started.deps)).toBe(0);
    expect(started.deps.sleep).toHaveBeenCalledTimes(1);

    const failed = harness({
      env: { OVERDECK_CONVERSATION: 'conv-abc' },
      resolveLane: vi.fn(async () => ({ id: 42, name: 'brisk-otter', run: 'hotel', key: '663', spawnError: 'codex not installed' })),
    });
    (failed.deps.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(json(201, LAUNCHED)).mockResolvedValueOnce(json(200, { activity: 'failed-to-start' }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel' }, failed.deps)).toBe(1);
    expect(failed.err.at(-1)).toContain('codex not installed');
  });

  it('PAN-5006: prints the Auto reason and the passed-over machines when Auto picks this machine', async () => {
    const { deps, fetchMock, err } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    fetchMock.mockResolvedValueOnce(json(201, {
      ...LAUNCHED,
      machine: null,
      placement: {
        label: 'home',
        reason: 'Auto → home (CPU pressure 0%, 31 GB free, 2 agents)',
        rejections: [{ environmentId: 'env-mac', label: 'mac', reason: 'no docker' }, { environmentId: 'env-fly', label: 'fly-1', reason: 'no docker' }],
      },
    }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel', machine: 'auto', wait: false }, deps)).toBe(0);
    expect(err).toEqual(['Auto → home (CPU pressure 0%, 31 GB free, 2 agents)', 'Passed over: mac: no docker; fly-1: no docker']);
  });

  it('PAN-5006: prints a remote Auto reason once', async () => {
    const { deps, fetchMock, err } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    const reason = 'Auto → desk (CPU pressure 2%, 64 GB free, 0 agents)';
    fetchMock.mockResolvedValueOnce(json(201, {
      ...LAUNCHED,
      machine: { environmentId: 'env-desk', label: 'desk', reason },
      placement: { label: 'desk', reason, rejections: [] },
    }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel', machine: 'auto', wait: false }, deps)).toBe(0);
    expect(err).toEqual([reason]);
  });

  it('PAN-5006: prints machine.reason from a dashboard without placement', async () => {
    const { deps, fetchMock, err } = harness({ env: { OVERDECK_CONVERSATION: 'conv-abc' } });
    const reason = 'Auto → desk (CPU pressure 2%, 64 GB free, 0 agents)';
    fetchMock.mockResolvedValueOnce(json(201, { ...LAUNCHED, machine: { environmentId: 'env-desk', label: 'desk', reason } }));
    expect(await laneStartCommand({ key: '663', role: 'builder', prompt: 'go', run: 'hotel', machine: 'auto', wait: false }, deps)).toBe(0);
    expect(err).toEqual([reason]);
  });
});

describe('pan lane wait', () => {
  const REPORT = { seq: 3, at: '2026-09-26T12:00:00.000Z', body: '# result' };
  it.each([
    [{ kind: 'report', report: { ...REPORT, status: 'done' } }, 0],
    [{ kind: 'report', report: { ...REPORT, status: 'blocked' } }, 4],
    [{ kind: 'report', report: { ...REPORT, status: 'failed' } }, 4],
    [{ kind: 'exited-without-report', lastAssistantMessage: 'bye', transcriptPath: null }, 2],
    [{ kind: 'timeout' }, 3],
  ] as Array<[WaitOutcome, number]>)('maps %j to exit %i', async (outcome, code) => {
    const { deps } = harness({ waitForLane: vi.fn(async () => outcome) });
    expect(await laneWaitCommand('conv-brisk-otter', {}, deps)).toBe(code);
    expect(deps.waitForLane).toHaveBeenCalledWith('brisk-otter', { afterSeq: undefined, timeoutMs: null });
  });

  it('prints the next cursor for a run wait, and exits 3 on timeout with the same cursor', async () => {
    const report = { kind: 'report' as const, lane: { name: 'brisk-otter', run: 'hotel', key: '663', activity: 'idle' as const, lastActivityAt: null }, report: { ...REPORT, status: 'done' as const }, cursor: '1790000000000.brisk-otter.3' };
    const first = harness({ waitForLaneSet: vi.fn(async () => report) });
    expect(await laneWaitCommand(undefined, { run: 'hotel' }, first.deps)).toBe(0);
    expect(first.out).toEqual(['# result']);
    expect(first.err).toEqual(['lane hotel/663 (brisk-otter) report 3: done; next: pan lane wait --run hotel --after 1790000000000.brisk-otter.3']);

    const idle = harness({ waitForLaneSet: vi.fn(async () => ({ kind: 'timeout' as const, cursor: report.cursor })) });
    expect(await laneWaitCommand(undefined, { run: 'hotel', after: report.cursor, timeout: '5' }, idle.deps)).toBe(3);
    expect(idle.err).toEqual([`no new lane report; next: pan lane wait --run hotel --after ${report.cursor}`]);
  });
});

describe('pan lane wait reapable hint (PAN-5094 wait-reapable-hint)', () => {
  const REPORT = { seq: 3, at: '2026-09-26T12:00:00.000Z', body: '# result' };
  const setReport = { kind: 'report' as const, lane: { name: 'brisk-otter', run: 'hotel', key: '663', activity: 'idle' as const, lastActivityAt: null }, report: { ...REPORT, status: 'done' as const }, cursor: '1790000000000.brisk-otter.3' };

  it('prints a reapable line before the status line for a run wait (ac1)', async () => {
    const { deps, fetchMock, err } = harness({ waitForLaneSet: vi.fn(async () => setReport) });
    fetchMock.mockImplementation(async (url: string) => (String(url).includes('/api/lanes?')
      ? json(200, { generatedAt: 'now', lanes: [{ name: 'reap-i1', reapable: true }, { name: 'reap-i2', reapable: false }] })
      : json(201, LAUNCHED)));

    expect(await laneWaitCommand(undefined, { run: 'hotel' }, deps)).toBe(0);

    expect(err).toEqual([
      'reapable: reap-i1 (superseded by a newer iteration); reap each with pan lane reap <name> before launching more lanes',
      'lane hotel/663 (brisk-otter) report 3: done; next: pan lane wait --run hotel --after 1790000000000.brisk-otter.3',
    ]);
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe('http://localhost:3011/api/lanes?run=hotel');
  });

  it('prints a reapable line for a single-lane wait when the lane has a run', async () => {
    const { deps, fetchMock, err } = harness({ waitForLane: vi.fn(async () => ({ kind: 'report' as const, report: { ...REPORT, status: 'done' as const } })) });
    fetchMock.mockImplementation(async (url: string) => (String(url).includes('/api/lanes?')
      ? json(200, { generatedAt: 'now', lanes: [{ name: 'reap-i1', reapable: true }] })
      : json(201, LAUNCHED)));

    expect(await laneWaitCommand('conv-brisk-otter', {}, deps)).toBe(0);

    expect(err[0]).toBe('reapable: reap-i1 (superseded by a newer iteration); reap each with pan lane reap <name> before launching more lanes');
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe('http://localhost:3011/api/lanes?run=hotel');
  });

  it('prints no reapable line, with the exit code unchanged, when GET /api/lanes answers 500 or the fetch throws (ac2)', async () => {
    const serverError = harness({ waitForLaneSet: vi.fn(async () => setReport) });
    serverError.fetchMock.mockImplementation(async (url: string) => (String(url).includes('/api/lanes?') ? json(500, { error: 'boom' }) : json(201, LAUNCHED)));
    expect(await laneWaitCommand(undefined, { run: 'hotel' }, serverError.deps)).toBe(0);
    expect(serverError.err.some((line) => line.startsWith('reapable:'))).toBe(false);

    const thrown = harness({ waitForLaneSet: vi.fn(async () => setReport) });
    thrown.fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/lanes?')) throw new DOMException('timed out', 'TimeoutError');
      return json(201, LAUNCHED);
    });
    expect(await laneWaitCommand(undefined, { run: 'hotel' }, thrown.deps)).toBe(0);
    expect(thrown.err.some((line) => line.startsWith('reapable:'))).toBe(false);
  });

  it('sends no GET /api/lanes request when the wait times out (ac3)', async () => {
    const { deps, fetchMock } = harness({ waitForLaneSet: vi.fn(async () => ({ kind: 'timeout' as const, cursor: '' })) });
    expect(await laneWaitCommand(undefined, { run: 'hotel' }, deps)).toBe(3);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pan lane reap and list', () => {
  it('sends park and keep false by default and keep true with --keep', async () => {
    const { deps, fetchMock } = harness();
    fetchMock.mockImplementation(async () => json(200, { removed: true, archived: true, parkedPatch: null, warnings: [] }));
    expect(await laneReapCommand('brisk-otter', {}, deps)).toBe(0);
    expect(sentBody(fetchMock, 0)).toEqual({ park: false, keep: false });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://localhost:3011/api/lanes/brisk-otter/reap');
    expect(await laneReapCommand('brisk-otter', { keep: true }, deps)).toBe(0);
    expect(sentBody(fetchMock, 1)).toEqual({ park: false, keep: true });
  });

  it('prints the archive warning and exits 0 when archiving failed', async () => {
    const warning = 'reaped, but archiving failed: Internal server error; archive conv 42 from the Command Deck';
    const { deps, fetchMock, out, err } = harness();
    fetchMock.mockResolvedValue(json(200, { removed: true, archived: false, parkedPatch: null, warnings: [warning] }));
    expect(await laneReapCommand('brisk-otter', {}, deps)).toBe(0);
    expect(out).toEqual(['Reaped lane hotel/663 (conv 42): directory removed, conversation not archived']);
    expect(err).toEqual([`warning: ${warning}`]);
  });

  it('shows archived in ACTIVITY for an archived lane', async () => {
    const lane = {
      id: 42, name: 'brisk-otter', run: 'hotel', key: '663', role: 'builder', iteration: 2, activity: 'stopped', archived: true,
      report: { seq: 1, status: 'done' }, git: null, model: 'claude-opus-5-5', costUsd: 1.5,
    };
    const { deps, fetchMock, out } = harness();
    fetchMock.mockResolvedValue(json(200, { generatedAt: 'now', lanes: [lane] }));
    expect(await laneListCommand({ run: 'hotel' }, deps)).toBe(0);
    expect(out[0]).toMatch(/^ID\s+RUN\/KEY\s+ROLE\s+MACHINE\s+ITER\s+ACTIVITY\s+REAPABLE\s+REPORT\s+FOR\s+VERDICT\s+BRANCH@SHA\s+AHEAD\s+DIRTY\s+MODEL\s+COST$/);
    expect(out[1]).toMatch(/^42\s+hotel\/663\s+builder\s+-\s+2\s+archived\s+-\s+#1 done\s+-\s+-\s+-\s+claude-opus-5-5\s+\$1\.50$/);
  });
});

describe('pan lane list --reapable (PAN-5094 list-reapable)', () => {
  function lanes() {
    return [
      { id: 1, name: 'reap-i1', run: 'hotel', key: '663', role: 'builder', iteration: 1, activity: 'stopped', archived: false, reapable: true, report: null, git: null, model: null, costUsd: null },
      { id: 2, name: 'reap-i2', run: 'hotel', key: '663', role: 'builder', iteration: 2, activity: 'idle', archived: false, reapable: false, report: null, git: null, model: null, costUsd: null },
    ];
  }

  it('shows REAPABLE after ACTIVITY with yes for a reapable lane (ac1)', async () => {
    const { deps, fetchMock, out } = harness();
    fetchMock.mockResolvedValue(json(200, { generatedAt: 'now', lanes: lanes() }));
    expect(await laneListCommand({ run: 'hotel' }, deps)).toBe(0);
    expect(out[1]).toMatch(/^1\s+hotel\/663\s+builder\s+-\s+1\s+stopped\s+yes\s+-/);
    expect(out[2]).toMatch(/^2\s+hotel\/663\s+builder\s+-\s+2\s+idle\s+-\s+-/);
  });

  it('--reapable prints only reapable lanes, and --reapable --json prints only those as JSON (ac2)', async () => {
    const { deps, fetchMock, out } = harness();
    fetchMock.mockResolvedValue(json(200, { generatedAt: 'now', lanes: lanes() }));
    expect(await laneListCommand({ run: 'hotel', reapable: true }, deps)).toBe(0);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatch(/^1\s+hotel\/663/);

    const jsonRun = harness();
    jsonRun.fetchMock.mockResolvedValue(json(200, { generatedAt: 'now', lanes: lanes() }));
    expect(await laneListCommand({ run: 'hotel', reapable: true, json: true }, jsonRun.deps)).toBe(0);
    const printed = JSON.parse(jsonRun.out[0]!) as Array<{ name: string }>;
    expect(printed.map((lane) => lane.name)).toEqual(['reap-i1']);
  });

  it('prints "No reapable lanes." on stderr and exits 0 when the filter leaves none (ac3)', async () => {
    const { deps, fetchMock, out, err } = harness();
    fetchMock.mockResolvedValue(json(200, { generatedAt: 'now', lanes: [lanes()[1]] }));
    expect(await laneListCommand({ run: 'hotel', reapable: true }, deps)).toBe(0);
    expect(out).toHaveLength(0);
    expect(err).toEqual(['No reapable lanes.']);
  });
});

describe('pan lane disk-check (PAN-5094 disk-check-verb)', () => {
  it('exits 1 when both --project and --path are passed, without calling checkDisk', async () => {
    const { deps } = harness();
    expect(await laneDiskCheckCommand({ project: 'lexerra', path: '/tmp/x' }, deps)).toBe(1);
    expect(deps.checkDisk).not.toHaveBeenCalled();
  });

  it('exits 1 and prints the error when checkDisk throws (ac3)', async () => {
    const { deps, err } = harness({ checkDisk: vi.fn(async () => { throw new Error('Unknown project: ghost'); }) });
    expect(await laneDiskCheckCommand({ project: 'ghost' }, deps)).toBe(1);
    expect(err).toEqual(['Unknown project: ghost']);
  });

  it('prints the refusal on stderr and exits 4 when the check refuses (ac3)', async () => {
    const { deps, err } = harness({ checkDisk: vi.fn(async () => diskCheck({ refusal: 'Disk low — only 5.0 GiB free …' })) });
    expect(await laneDiskCheckCommand({ project: 'lexerra' }, deps)).toBe(4);
    expect(err).toEqual(['Disk low — only 5.0 GiB free …']);
  });

  it('prints a Disk ok line on stdout and exits 0 when there is room (ac3)', async () => {
    const { deps, out } = harness({ checkDisk: vi.fn(async () => diskCheck({ path: '/p/lanes', bytes: 2 * 1024 ** 3, availableBytes: 50 * 1024 ** 3 })) });
    expect(await laneDiskCheckCommand({ project: 'lexerra' }, deps)).toBe(0);
    expect(out).toEqual(['Disk ok: 50.0 GiB free on the filesystem holding /p/lanes; a new lane needs 2.0 GiB; the safety floor is 10.0 GiB.']);
  });

  it('prints a could-not-read line when availableBytes is null', async () => {
    const { deps, out } = harness({ checkDisk: vi.fn(async () => diskCheck({ path: '/p/lanes', availableBytes: null })) });
    expect(await laneDiskCheckCommand({ path: '/p/lanes' }, deps)).toBe(0);
    expect(out).toEqual(['Disk ok: could not read free space on /p/lanes, so there is nothing to compare.']);
  });

  it('prints the Not lanes line naming each unregistered directory, on both the ok and refused paths (ac4)', async () => {
    const ok = harness({ checkDisk: vi.fn(async () => diskCheck({ unregistered: ['/p/lanes/a', '/p/lanes/b'] })) });
    expect(await laneDiskCheckCommand({ project: 'lexerra' }, ok.deps)).toBe(0);
    expect(ok.out[1]).toBe('Not lanes (no lane row, so pan lane reap cannot remove them): /p/lanes/a, /p/lanes/b. '
      + 'Remove each with git worktree remove <dir> once its work is merged or saved.');

    const refused = harness({ checkDisk: vi.fn(async () => diskCheck({ refusal: 'Disk low — …', unregistered: ['/p/lanes/c'] })) });
    expect(await laneDiskCheckCommand({ project: 'lexerra' }, refused.deps)).toBe(4);
    expect(refused.out).toEqual(['Not lanes (no lane row, so pan lane reap cannot remove them): /p/lanes/c. '
      + 'Remove each with git worktree remove <dir> once its work is merged or saved.']);
  });
});
