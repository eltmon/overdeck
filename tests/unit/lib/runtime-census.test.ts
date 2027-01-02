import { afterEach, describe, expect, it, vi } from 'vitest';

// PAN-4739: the default census reads tmux and ps through child_process. tmux
// without a UTF-8 locale (Fly's pan serve) prints -F tabs as '_'; this fake
// answers like that unless the client passes -u.
const LOCALE_LESS_LIST_PANES = 'conv-20261102-2889_565_0_\n';
// PAN-5804: when set, `tmux list-panes` fails with this error instead of answering.
const listPanesFailure = vi.hoisted(() => ({ error: null as unknown }));
// PAN-6476: when set, `ps` fails with this error instead of answering.
const psFailure = vi.hoisted(() => ({ error: null as unknown }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = vi.fn((cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out: unknown) => void) => {
    let stdout = '';
    if (cmd === 'tmux' && args.includes('list-panes')) {
      if (listPanesFailure.error) {
        cb(listPanesFailure.error, undefined);
        return;
      }
      stdout = args.includes('-u') ? 'conv-20261102-2889\t565\t0\t\n' : LOCALE_LESS_LIST_PANES;
    }
    if (cmd === 'ps') {
      if (psFailure.error) {
        cb(psFailure.error, undefined);
        return;
      }
      stdout = ' 565 91 565 0.0 4096 bash bash\n 599 565 565 1.0 8192 node node\n 629 599 565 2.0 9000 claude claude\n';
    }
    cb(null, { stdout, stderr: '' });
  });
  return { ...actual, execFile };
});
vi.mock('../../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/config-yaml.js')>();
  return { ...actual, loadConfigSync: () => ({ config: { tmux: { configMode: 'inherit-user' } } }) };
});

import { execFile as mockedExecFile } from 'child_process';

import {
  readRuntimeProcessTable,
  createRuntimeCensusService,
  descendantPidsForSession,
  listHostTmuxPanes,
  panePidsForSession,
  parseRuntimeProcessTable,
  refreshRuntimeCensus,
  runtimeCensusHasHarnessProcess,
} from '../../../src/lib/runtime-census.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../../../src/lib/host-tools.js';
import { parseTmuxPaneRecords } from '../../../src/lib/tmux.js';

const pane = (sessionName: string, panePid: number) => ({
  sessionName,
  panePid,
  paneDead: false,
  paneDeadStatus: null,
});

const process = (pid: number, ppid: number, comm: string) => ({
  pid,
  ppid,
  pgid: pid,
  cpuPercent: 1,
  rssBytes: 1024,
  comm,
  command: comm,
});

const execFileError = (message: string, fields: Record<string, unknown>): Error =>
  Object.assign(new Error(`Command failed: tmux -L overdeck -u list-panes -a\n${message}`), fields);

afterEach(() => {
  listPanesFailure.error = null;
  psFailure.error = null;
  resetHostToolsForTests();
  (mockedExecFile as unknown as ReturnType<typeof vi.fn>).mockClear();
});

describe('runtime census', () => {
  it('parses one ps table into process records', () => {
    expect(parseRuntimeProcessTable([
      ' 100 1 100 2.5 1024 bash bash launcher.sh',
      ' 101 100 100 7.0 2048 node node pty-supervisor.js',
    ].join('\n'))).toEqual([
      { pid: 100, ppid: 1, pgid: 100, cpuPercent: 2.5, rssBytes: 1024 * 1024, comm: 'bash', command: 'bash launcher.sh' },
      { pid: 101, ppid: 100, pgid: 100, cpuPercent: 7, rssBytes: 2048 * 1024, comm: 'node', command: 'node pty-supervisor.js' },
    ]);
  });

  it('is single-flight, TTL-cached, and keeps the last good census on refresh failure', async () => {
    let now = 1_000;
    let resolvePanes!: (value: ReturnType<typeof pane>[]) => void;
    const listPanes = vi.fn(() => new Promise<ReturnType<typeof pane>[]>((resolve) => { resolvePanes = resolve; }));
    const readProcesses = vi.fn().mockResolvedValue([process(100, 1, 'bash')]);
    const service = createRuntimeCensusService({ listPanes, readProcesses, now: () => now, ttlMs: 3_000 });

    const first = service.get();
    const concurrent = service.get();
    expect(listPanes).toHaveBeenCalledOnce();
    expect(readProcesses).toHaveBeenCalledOnce();

    resolvePanes([pane('conv-one', 100)]);
    const [firstResult, concurrentResult] = await Promise.all([first, concurrent]);
    expect(firstResult).toBe(concurrentResult);
    expect(firstResult.sessionNames.has('conv-one')).toBe(true);

    now += 2_000;
    expect(await service.get()).toBe(firstResult);
    expect(listPanes).toHaveBeenCalledOnce();

    now += 2_000;
    listPanes.mockRejectedValueOnce(new Error('tmux unavailable'));
    const stale = await service.get({ fresh: true });
    expect(stale).toMatchObject({
      available: false,
      tmuxAvailable: false,
      processAvailable: true,
      stale: true,
      error: 'tmux unavailable',
    });
    expect(stale.sessionNames.has('conv-one')).toBe(true);
  });

  it('keeps tmux liveness usable while process inspection fails open', async () => {
    const service = createRuntimeCensusService({
      listPanes: async () => [pane('conv-live', 100)],
      readProcesses: async () => { throw new Error('ps unavailable'); },
    });
    const census = await service.get();

    expect(census).toMatchObject({ available: true, tmuxAvailable: true, processAvailable: false });
    expect(census.sessionNames.has('conv-live')).toBe(true);
    expect(runtimeCensusHasHarnessProcess(census, 'conv-live')).toBe(true);
  });

  it('indexes pane roots and process descendants for liveness and memory consumers', async () => {
    const service = createRuntimeCensusService({
      listPanes: async () => [pane('conv-live', 100), pane('conv-corpse', 200)],
      readProcesses: async () => [
        process(100, 1, 'bash'),
        process(101, 100, 'node'),
        process(102, 101, 'claude'),
        process(200, 1, 'bash'),
        process(201, 200, 'sleep'),
      ],
    });
    const census = await service.get();

    expect(panePidsForSession(census, 'conv-live')).toEqual([100]);
    expect([...descendantPidsForSession(census, 'conv-live')]).toEqual([100, 101, 102]);
    expect(runtimeCensusHasHarnessProcess(census, 'conv-live')).toBe(true);
    expect(runtimeCensusHasHarnessProcess(census, 'conv-corpse')).toBe(false);
  });

  it('keeps a live session when tmux runs without a UTF-8 locale (PAN-4739, Fly machine)', async () => {
    // The line list-panes -a printed on the locale-less Fly serve: no tab survives.
    expect(parseTmuxPaneRecords(LOCALE_LESS_LIST_PANES)).toEqual([]);

    const census = await refreshRuntimeCensus();

    expect(census.available).toBe(true);
    expect(census.sessionNames.has('conv-20261102-2889')).toBe(true);
    expect(runtimeCensusHasHarnessProcess(census, 'conv-20261102-2889')).toBe(true);
  });

  it('listHostTmuxPanes rejects with ENOENT and calls execFile 0 times when tmux is missing (PAN-5168)', async () => {
    setHostToolFinderForTests(() => null);

    await expect(listHostTmuxPanes()).rejects.toMatchObject({ code: 'ENOENT' });

    const tmuxCalls = (mockedExecFile as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([cmd]) => cmd === 'tmux');
    expect(tmuxCalls).toHaveLength(0);
  });

  it('zero-session tmux server yields an available census with no panes', async () => {
    listPanesFailure.error = execFileError('no current target', { code: 1, stderr: 'no current target\n' });

    const census = await refreshRuntimeCensus();

    expect(census.available).toBe(true);
    expect(census.error).toBeNull();
    expect(census.sessionNames.size).toBe(0);
  });

  it('a list-panes timeout keeps the census unavailable', async () => {
    listPanesFailure.error = execFileError('', { killed: true, signal: 'SIGTERM', code: null, stderr: '' });

    const census = await refreshRuntimeCensus();

    expect(census.available).toBe(false);
    expect(census.error).toEqual(expect.any(String));
  });

  it('a connect failure keeps the census unavailable', async () => {
    const stderr = 'error connecting to /tmp/tmux-1000/overdeck (No such file or directory)\n';
    listPanesFailure.error = execFileError(stderr, { code: 1, stderr });

    const census = await refreshRuntimeCensus();

    expect(census.available).toBe(false);
    expect(census.error).toContain('error connecting to');
  });

  it('reports tmuxAvailable false when tmux is missing (PAN-5168)', async () => {
    setHostToolFinderForTests(() => null);

    const service = createRuntimeCensusService({
      listPanes: listHostTmuxPanes,
      readProcesses: async () => [],
    });
    const census = await service.get();

    expect(census.tmuxAvailable).toBe(false);
  });

  it('PAN-6476: the census ps read is killed after 10 s with SIGKILL', async () => {
    await refreshRuntimeCensus();

    const psCalls = (mockedExecFile as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([cmd]) => cmd === 'ps');
    expect(psCalls).toHaveLength(1);
    expect(psCalls[0]![2]).toMatchObject({ timeout: 10000, killSignal: 'SIGKILL' });
  });

  it('PAN-6476: a timed-out ps releases the census single-flight', async () => {
    psFailure.error = execFileError('', { killed: true, signal: 'SIGKILL', code: null, stderr: '' });

    const census1 = await refreshRuntimeCensus();
    expect(census1.processAvailable).toBe(false);
    expect(census1.error).toEqual(expect.any(String));

    psFailure.error = null;
    const psCallsBefore = (mockedExecFile as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([cmd]) => cmd === 'ps').length;

    const census2 = await refreshRuntimeCensus();
    expect(census2.processAvailable).toBe(true);

    const psCallsAfter = (mockedExecFile as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(([cmd]) => cmd === 'ps').length;
    expect(psCallsAfter).toBe(psCallsBefore + 1);
  });
});

it('starts no ps on Windows, which has none (PAN-8476)', async () => {
  const psCalls = () => vi.mocked(mockedExecFile).mock.calls.filter(([cmd]) => cmd === 'ps').length;
  const before = psCalls();
  await expect(readRuntimeProcessTable('win32')).rejects.toThrow('no process list for the tmux census on Windows');
  expect(psCalls()).toBe(before);
  await readRuntimeProcessTable('linux');
  expect(psCalls()).toBe(before + 1);
});
