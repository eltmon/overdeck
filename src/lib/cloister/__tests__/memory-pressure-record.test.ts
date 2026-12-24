/**
 * PAN-7055: the durable record of who used the host's memory when it ran out.
 * Process tables are injected; nothing here runs `ps` or reads the host.
 */
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseRuntimeProcessTable, type RuntimeCensus } from '../../runtime-census.js';
import {
  appendMemoryPressureRecord,
  createProcessOwnerLookup,
  MAX_GROUPS,
  MAX_RECORDS,
  parseProcessNames,
  readMemoryPressureRecords,
  recordMemoryPressure,
  topMemoryGroups,
  trimMemoryPressureRecords,
  type MemoryPressureReading,
  type MemoryPressureRecord,
} from '../memory-pressure-record.js';

const MIB = 1024 ** 2;
const HOME = '/home/op/.overdeck';

interface Row { pid: number; ppid: number; pgid: number; mib: number; comm: string; command?: string }

function census(rows: Row[], panes: Array<[session: string, panePid: number]> = []): RuntimeCensus {
  return {
    processAvailable: true,
    panesBySession: new Map(panes.map(([session, panePid]) => [session, [{ sessionName: session, panePid }]])),
    processesByPid: new Map(rows.map((row) => [row.pid, {
      pid: row.pid, ppid: row.ppid, pgid: row.pgid, cpuPercent: 0, rssBytes: row.mib * MIB, comm: row.comm, command: row.command ?? row.comm,
    }])),
  } as unknown as RuntimeCensus;
}

function groupsOf(table: RuntimeCensus) {
  return topMemoryGroups(table.processesByPid.values(), createProcessOwnerLookup(table));
}

const HERDR_CONVERSATION: Row[] = [
  { pid: 100, ppid: 1, pgid: 100, mib: 50, comm: 'herdr' },
  { pid: 200, ppid: 100, pgid: 200, mib: 5, comm: 'bash', command: `bash ${HOME}/conversations/conv-20261223-3f2a/launcher.sh` },
  { pid: 201, ppid: 200, pgid: 201, mib: 900, comm: 'claude', command: 'claude --settings {"token":"hunter2"}' },
  { pid: 300, ppid: 201, pgid: 300, mib: 700, comm: 'node', command: 'node build.js --password=hunter2' },
  { pid: 301, ppid: 300, pgid: 300, mib: 800, comm: 'esbuild', command: 'esbuild --key hunter2' },
];

describe('topMemoryGroups', () => {
  it('sums a process group and names the conversation it runs under', () => {
    expect(groupsOf(census(HERDR_CONVERSATION)).slice(0, 2)).toEqual([
      { pgid: 300, names: ['esbuild', 'node'], processes: 2, rssBytes: 1500 * MIB, owner: 'conv-20261223-3f2a' },
      { pgid: 201, names: ['claude'], processes: 1, rssBytes: 900 * MIB, owner: 'conv-20261223-3f2a' },
    ]);
  });

  it('never carries a command-line argument', () => {
    expect(JSON.stringify(groupsOf(census(HERDR_CONVERSATION)))).not.toContain('hunter2');
  });

  it('names a tmux agent by its session, and drops a session name that is not an Overdeck id', () => {
    const rows: Row[] = [
      { pid: 10, ppid: 1, pgid: 10, mib: 20, comm: 'claude' },
      { pid: 20, ppid: 1, pgid: 20, mib: 10, comm: 'vim' },
    ];
    const groups = groupsOf(census(rows, [['agent-pan-7055', 10], ['my secret plan', 20]]));
    expect(groups.map((group) => group.owner)).toEqual(['agent-pan-7055', null]);
  });

  it('names macOS processes, whose `comm` is a path cut to 16 characters', () => {
    // The shape of `ps -eo pid=,ppid=,pgid=,pcpu=,rss=,comm=,args=` on macOS.
    const rows = parseRuntimeProcessTable([
      ' 1000     1  1000   1.0 3000000 /Applications/Go /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --profile=hunter2',
      ' 1001     1  1001   0.5 2000000 /opt/homebrew/bi /opt/homebrew/bin/node /Applications/Secret.app/x --key hunter2',
      ' 1002     1  1002   0.5 1000000 /Users/ed/.local /Users/ed/.local/bin/claude --settings hunter2',
      ' 1003     1  1003   0.5  900000 claude           claude --settings hunter2',
      ' 1004     1  1004   0.5  800000 /Library/Applica /Library/Application Support/Tool/helper --key hunter2',
    ].join('\n'));
    const groups = topMemoryGroups(rows, () => null);
    expect(groups.map((group) => group.names)).toEqual([['Google Chrome'], ['node'], ['claude'], ['claude'], ['Application']]);
  });

  it('bounds the groups and the names, and skips processes with no resident memory', () => {
    const rows: Row[] = Array.from({ length: 40 }, (_, i) => ({ pid: i + 10, ppid: 1, pgid: i < 6 ? 10 : i + 10, mib: 40 - i, comm: `p${i}` }));
    rows.push({ pid: 2, ppid: 0, pgid: 0, mib: 0, comm: 'kthreadd' });
    const groups = groupsOf(census(rows));
    expect(groups).toHaveLength(MAX_GROUPS);
    expect(groups[0]).toMatchObject({ pgid: 10, names: ['p0', 'p1', 'p2'], processes: 6 });
    expect(groups.some((group) => group.pgid === 0)).toBe(false);
  });

  it('stops at a parent loop', () => {
    const looped = census([
      { pid: 5, ppid: 6, pgid: 5, mib: 1, comm: 'a' },
      { pid: 6, ppid: 5, pgid: 6, mib: 1, comm: 'b' },
    ]);
    expect(createProcessOwnerLookup(looped)(5)).toBeNull();
  });
});

describe('parseProcessNames', () => {
  it('keeps only the first word of a name, because npm puts arguments in its own', () => {
    expect(parseProcessNames('    1     0     1  20160 launchd\n  612     1   612 512000 npm exec hunter2\nps: bad\n')).toEqual([
      { pid: 1, ppid: 0, pgid: 1, rssBytes: 20160 * 1024, comm: 'launchd' },
      { pid: 612, ppid: 1, pgid: 612, rssBytes: 512000 * 1024, comm: 'npm' },
    ]);
  });
});

describe('the record file', () => {
  let dir: string;
  let file: string;
  const reading = (n: number): MemoryPressureReading => ({
    at: new Date(Date.UTC(2026, 11, 23, 16, n)).toISOString(),
    availableBytes: 700 * MIB,
    totalBytes: 48 * 1024 * MIB,
    swapFreeBytes: null,
    swapTotalBytes: null,
    trigger: 'hard',
  });
  const record = (n: number, groups: MemoryPressureRecord['groups'] = null): MemoryPressureRecord => ({ v: 1, ...reading(n), groups });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memory-pressure-'));
    file = join(dir, 'metrics', 'memory-pressure.jsonl');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('has no records before the first write', async () => {
    expect(await readMemoryPressureRecords(file)).toEqual([]);
  });

  it('keeps the last line of an entry, and a line after one cut short by a freeze', async () => {
    await appendMemoryPressureRecord(record(1), file);
    await appendMemoryPressureRecord(record(1, []), file);
    await appendFile(file, '{"v":1,"at":"2026-12-23T16:0');
    await appendMemoryPressureRecord(record(2), file);
    expect(await readMemoryPressureRecords(file)).toEqual([record(1, []), record(2)]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('trims to the newest records, one line each', async () => {
    for (let n = 0; n < MAX_RECORDS + 3; n += 1) await appendMemoryPressureRecord(record(n), file);
    await trimMemoryPressureRecords(file);
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(MAX_RECORDS);
    expect(JSON.parse(lines[0]!)).toEqual(record(3));
    expect(JSON.parse(lines.at(-1)!)).toEqual(record(MAX_RECORDS + 2));
  });

  describe('recordMemoryPressure', () => {
    const deps = () => ({
      append: (entry: MemoryPressureRecord) => appendMemoryPressureRecord(entry, file),
      trim: () => trimMemoryPressureRecords(file),
      readProcessNames: vi.fn(async () => ''),
      log: vi.fn(),
    });

    it('writes the reading before the process table answers, then adds the groups', async () => {
      let answer!: (table: RuntimeCensus) => void;
      const wired = deps();
      const appended: MemoryPressureRecord[] = [];
      const firstWrite = new Promise<void>((resolve) => {
        const append = wired.append;
        wired.append = async (entry) => { await append(entry); appended.push(entry); resolve(); };
      });
      const done = recordMemoryPressure(reading(1), new Promise((resolve) => { answer = resolve; }), wired);

      await firstWrite;
      expect(await readMemoryPressureRecords(file)).toEqual([record(1)]);

      answer(census(HERDR_CONVERSATION));
      await done;
      const [saved] = await readMemoryPressureRecords(file);
      expect(saved?.groups?.[0]).toMatchObject({ pgid: 300, owner: 'conv-20261223-3f2a' });
      expect(appended).toHaveLength(2);
      expect(wired.readProcessNames).not.toHaveBeenCalled();
      expect(wired.log).not.toHaveBeenCalled();
    });

    it('reads names without command lines when the census has no process table', async () => {
      const wired = deps();
      wired.readProcessNames.mockResolvedValue('  612     1   612 512000 Google Chrome He\n');
      await recordMemoryPressure(reading(1), Promise.resolve(null), wired);
      expect(await readMemoryPressureRecords(file)).toEqual([record(1, [
        { pgid: 612, names: ['Google'], processes: 1, rssBytes: 512000 * 1024, owner: null },
      ])]);
    });

    it('keeps the reading and logs one line when no process table can be read', async () => {
      const wired = deps();
      wired.readProcessNames.mockRejectedValue(new Error('ps timed out'));
      await recordMemoryPressure(reading(1), Promise.reject(new Error('no census')), wired);
      expect(await readMemoryPressureRecords(file)).toEqual([record(1)]);
      expect(wired.log.mock.calls).toEqual([
        ['[deacon] memory-pressure-record: writing the process groups failed: ps timed out'],
      ]);
    });

    it('never rejects when the disk refuses the write', async () => {
      const wired = { ...deps(), append: async () => { throw new Error('ENOSPC'); }, trim: async () => {} };
      await expect(recordMemoryPressure(reading(1), Promise.resolve(census([])), wired)).resolves.toBeUndefined();
      expect(wired.log).toHaveBeenCalledTimes(2);
    });

    it('writes one record at a time', async () => {
      let answer!: (table: RuntimeCensus | null) => void;
      const first = deps();
      const second = { ...deps(), append: vi.fn(async () => {}) };
      const running = recordMemoryPressure(reading(1), new Promise((resolve) => { answer = resolve; }), first);
      await recordMemoryPressure(reading(2), Promise.resolve(null), second);
      expect(second.append).not.toHaveBeenCalled();
      expect(second.log).toHaveBeenCalledOnce();

      answer(census([]));
      await running;
      await recordMemoryPressure(reading(3), Promise.resolve(census([])), second);
      expect(second.append).toHaveBeenCalledTimes(2);
    });
  });
});
