import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  countInotifyWatches,
  INOTIFY_SCAN_DEADLINE_MS,
  parseProcLimit,
  sampleInotify,
  type InotifySample,
  type InotifyScanAdapters,
  type InotifyScanWorker,
} from '../inotify.js';

const FDINFO_THREE_WATCHES = [
  'pos:\t0',
  'flags:\t02004000',
  'mnt_id:\t15',
  'ino:\t1049',
  'inotify wd:1 ino:2 sdev:800011 mask:3cc',
  'inotify wd:2 ino:3 sdev:800011 mask:3cc',
  'inotify wd:3 ino:4 sdev:800011 mask:3cc',
  '',
].join('\n');

describe('countInotifyWatches', () => {
  it('counts inotify wd lines', () => {
    expect(countInotifyWatches(FDINFO_THREE_WATCHES)).toBe(3);
  });

  it('returns zero for a non-inotify fdinfo', () => {
    expect(countInotifyWatches('pos:\t0\nflags:\t02\n')).toBe(0);
  });
});

describe('parseProcLimit', () => {
  it('parses a positive integer', () => {
    expect(parseProcLimit('1048576\n')).toBe(1048576);
  });

  it('rejects garbage and non-positive values', () => {
    expect(parseProcLimit('')).toBeNull();
    expect(parseProcLimit('abc')).toBeNull();
    expect(parseProcLimit('0')).toBeNull();
  });
});

function fakeProc(): InotifyScanAdapters {
  // pid 100 holds two inotify fds (3 + 3 watches); pid 200 holds none;
  // pid 300 is another user's process (EACCES on fd readdir).
  const dirs = new Map<string, string[]>([
    ['/proc', ['100', '200', '300', 'self', 'meminfo']],
    ['/proc/100/fd', ['0', '4', '7']],
    ['/proc/200/fd', ['0']],
  ]);
  const links = new Map<string, string>([
    ['/proc/100/fd/0', '/dev/pts/1'],
    ['/proc/100/fd/4', 'anon_inode:inotify'],
    ['/proc/100/fd/7', 'anon_inode:inotify'],
    ['/proc/200/fd/0', '/dev/null'],
  ]);
  const files = new Map<string, string>([
    ['/proc/100/fdinfo/4', FDINFO_THREE_WATCHES],
    ['/proc/100/fdinfo/7', FDINFO_THREE_WATCHES],
    ['/proc/100/cmdline', 'node\0./node_modules/.bin/vite\0--host\0'],
    ['/proc/sys/fs/inotify/max_user_watches', '1048576\n'],
    ['/proc/sys/fs/inotify/max_user_instances', '8192\n'],
  ]);
  return {
    readdir: async (path) => {
      const entries = dirs.get(path);
      if (!entries) throw new Error('EACCES');
      return entries;
    },
    readlink: async (path) => {
      const target = links.get(path);
      if (!target) throw new Error('ENOENT');
      return target;
    },
    readFile: async (path) => {
      const content = files.get(path);
      if (content == null) throw new Error('ENOENT');
      return content;
    },
  };
}

describe('sampleInotify', () => {
  it('totals watches and instances across readable pids and reports top consumers', async () => {
    const sample = await sampleInotify(fakeProc());
    expect(sample).not.toBeNull();
    expect(sample!.watchesUsed).toBe(6);
    expect(sample!.instancesUsed).toBe(2);
    expect(sample!.watchesMax).toBe(1048576);
    expect(sample!.instancesMax).toBe(8192);
    expect(sample!.topConsumers).toEqual([
      { pid: 100, watches: 6, command: 'node ./node_modules/.bin/vite --host' },
    ]);
  });

  it('returns null when /proc is unavailable', async () => {
    const adapters = fakeProc();
    const sample = await sampleInotify({
      ...adapters,
      readdir: async (path) => {
        if (path === '/proc') throw new Error('ENOENT');
        return adapters.readdir(path);
      },
    });
    expect(sample).toBeNull();
  });
});

describe('sampleInotify adapter path bounds (PAN-6482)', () => {
  it('batches FD readlink calls concurrently within a PID instead of sequentially', async () => {
    const fds = Array.from({ length: 20 }, (_, index) => String(index));
    let inFlight = 0;
    let maxInFlight = 0;
    const sample = await sampleInotify({
      readdir: async (path) => (path === '/proc' ? ['100'] : fds),
      readlink: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return 'anon_inode:inotify';
      },
      readFile: async (path) => {
        if (path.includes('/fdinfo/')) return 'inotify wd:1 ino:2 sdev:800011 mask:3cc\n';
        throw new Error('ENOENT');
      },
    });
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(sample?.instancesUsed).toBe(20);
    expect(sample?.watchesUsed).toBe(20);
  });

  it('aborts and returns null when the scan deadline expires', async () => {
    // 20 pids span three PID batches of 8; the clock passes the deadline
    // during the first batch, so no pid past the first batch is ever read.
    const pids = Array.from({ length: 20 }, (_, index) => String(100 + index));
    let clock = 0;
    const scannedPids = new Set<string>();
    const sample = await sampleInotify({
      readdir: async (path) => {
        if (path === '/proc') return pids;
        scannedPids.add(path.split('/')[2]!);
        return ['3', '4'];
      },
      readlink: async () => {
        clock += 60;
        return 'anon_inode:inotify';
      },
      readFile: async () => 'inotify wd:1 ino:2 sdev:800011 mask:3cc\n',
    }, { deadlineMs: 100, now: () => clock });
    expect(sample).toBeNull();
    expect(scannedPids.size).toBeLessThanOrEqual(8);
    expect(scannedPids.has('119')).toBe(false);
  });
});

describe('sampleInotify worker host guard (PAN-6482)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function hungWorker(): InotifyScanWorker & { terminate: ReturnType<typeof vi.fn> } {
    return {
      once: () => undefined,
      terminate: vi.fn(async () => 1),
      unref: () => undefined,
    };
  }

  it('terminates a worker that never answers and resolves null at deadline + 1 s', async () => {
    const worker = hungWorker();
    let settled: InotifySample | null | 'pending' = 'pending';
    void sampleInotify(undefined, {
      procRoot: '/nonexistent-proc-fixture',
      createWorker: () => worker,
    }).then((sample) => {
      settled = sample;
    });

    await vi.advanceTimersByTimeAsync(INOTIFY_SCAN_DEADLINE_MS + 999);
    expect(settled).toBe('pending');
    expect(worker.terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeNull();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('resolves null when the worker cannot be created', async () => {
    const sample = await sampleInotify(undefined, {
      procRoot: '/nonexistent-proc-fixture',
      createWorker: () => {
        throw new Error('worker threads unavailable');
      },
    });
    expect(sample).toBeNull();
  });
});

/**
 * The pre-PAN-6482 sequential scan, kept verbatim in the test as the
 * reference: the worker and the batched adapter path must report exactly
 * what it reported on the same /proc tree.
 */
async function referenceSequentialSample(adapters: InotifyScanAdapters): Promise<InotifySample | null> {
  let procEntries: string[];
  try {
    procEntries = await adapters.readdir('/proc');
  } catch {
    return null;
  }
  const scans: Array<{ pid: number; watches: number; instances: number }> = [];
  for (const pid of procEntries.filter((entry) => /^\d+$/.test(entry)).map(Number)) {
    let fds: string[];
    try {
      fds = await adapters.readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    let watches = 0;
    let instances = 0;
    for (const fd of fds) {
      let target: string;
      try {
        target = await adapters.readlink(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      if (!target.includes('inotify')) continue;
      instances += 1;
      try {
        watches += countInotifyWatches(await adapters.readFile(`/proc/${pid}/fdinfo/${fd}`));
      } catch {
        // fd closed between readdir and readFile
      }
    }
    if (instances > 0) scans.push({ pid, watches, instances });
  }
  const readLimit = async (path: string): Promise<number | null> => {
    try {
      return parseProcLimit(await adapters.readFile(path));
    } catch {
      return null;
    }
  };
  const readCommand = async (pid: number): Promise<string> => {
    try {
      const command = (await adapters.readFile(`/proc/${pid}/cmdline`)).replaceAll('\0', ' ').trim();
      return command.length > 120 ? `${command.slice(0, 117)}…` : command;
    } catch {
      return `pid ${pid}`;
    }
  };
  const top = [...scans].sort((a, b) => b.watches - a.watches).slice(0, 5);
  return {
    watchesUsed: scans.reduce((sum, scan) => sum + scan.watches, 0),
    watchesMax: await readLimit('/proc/sys/fs/inotify/max_user_watches'),
    instancesUsed: scans.reduce((sum, scan) => sum + scan.instances, 0),
    instancesMax: await readLimit('/proc/sys/fs/inotify/max_user_instances'),
    topConsumers: await Promise.all(top.map(async (scan) => ({
      pid: scan.pid,
      watches: scan.watches,
      command: await readCommand(scan.pid),
    }))),
  };
}

function watchLines(count: number): string {
  return Array.from({ length: count }, (_, index) => `inotify wd:${index + 1} ino:${index + 2} sdev:800011 mask:3cc`)
    .join('\n') + '\n';
}

/**
 * Builds a /proc-shaped tree on disk. fd entries are dangling symlinks whose
 * target text is what /proc reports (`anon_inode:inotify`, `/dev/null`), so
 * readlink returns the same strings it would on a live host.
 */
function buildProcFixture(root: string): void {
  const pid = (id: number, fds: Array<{ fd: number; target: string; watches?: number }>, cmdline?: string): void => {
    mkdirSync(join(root, String(id), 'fd'), { recursive: true });
    mkdirSync(join(root, String(id), 'fdinfo'), { recursive: true });
    for (const { fd, target, watches } of fds) {
      symlinkSync(target, join(root, String(id), 'fd', String(fd)));
      if (watches !== undefined) writeFileSync(join(root, String(id), 'fdinfo', String(fd)), watches === 0 ? 'pos:\t0\n' : watchLines(watches));
    }
    if (cmdline !== undefined) writeFileSync(join(root, String(id), 'cmdline'), cmdline);
  };
  // pid 100: 40 fds (more than one FD batch), every third one an inotify instance.
  pid(100, Array.from({ length: 40 }, (_, fd) => (fd % 3 === 0
    ? { fd, target: 'anon_inode:inotify', watches: fd }
    : { fd, target: '/dev/null' })), 'node\0./node_modules/.bin/vite\0--host\0');
  // pid 101: an inotify fd whose fdinfo vanished (counts the instance, zero watches).
  pid(101, [{ fd: 0, target: '/dev/pts/1' }, { fd: 5, target: 'anon_inode:inotify' }]);
  // pid 102: no inotify at all.
  pid(102, [{ fd: 0, target: 'pipe:[1234]' }, { fd: 1, target: 'socket:[99]' }], 'bash\0');
  // pids 103..112: one inotify fd each, varying watch counts, a long command line.
  for (let id = 103; id <= 112; id += 1) {
    pid(id, [{ fd: 9, target: 'anon_inode:inotify', watches: id - 100 }], `${'x'.repeat(130)}\0${id}\0`);
  }
  // A non-numeric entry and a pid with no readable fd directory.
  mkdirSync(join(root, 'self'));
  mkdirSync(join(root, '113'));
  mkdirSync(join(root, 'sys', 'fs', 'inotify'), { recursive: true });
  writeFileSync(join(root, 'sys', 'fs', 'inotify', 'max_user_watches'), '1048576\n');
  writeFileSync(join(root, 'sys', 'fs', 'inotify', 'max_user_instances'), '8192\n');
}

describe('sampleInotify value parity (PAN-6482)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-6482-proc-'));
    buildProcFixture(root);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function fixtureAdapters(): InotifyScanAdapters {
    const map = (path: string): string => root + path.slice('/proc'.length);
    return {
      readdir: (path) => readdir(map(path)),
      readlink: (path) => readlink(map(path)),
      readFile: (path) => readFile(map(path), 'utf-8'),
    };
  }

  it('worker, batched adapter path and the old sequential scan report identical samples', async () => {
    const reference = await referenceSequentialSample(fixtureAdapters());
    const batched = await sampleInotify(fixtureAdapters());
    const worker = await sampleInotify(undefined, { procRoot: root });

    expect(reference).not.toBeNull();
    expect(reference!.instancesUsed).toBe(14 + 1 + 10);
    expect(reference!.watchesUsed).toBe(273 + 0 + 75);
    expect(reference!.topConsumers.map((consumer) => consumer.pid)).toEqual([100, 112, 111, 110, 109]);
    expect(batched).toEqual(reference);
    expect(worker).toEqual(reference);
  }, 15_000);

  it('the worker returns null when the proc root is unreadable', async () => {
    expect(await sampleInotify(undefined, { procRoot: join(root, 'missing') })).toBeNull();
  }, 15_000);
});

describe('sampleInotify default worker on a live host (PAN-6482)', () => {
  it('scans the real /proc in a worker well inside the deadline (null off Linux)', async () => {
    if (process.platform !== 'linux') {
      expect(await sampleInotify()).toBeNull();
      return;
    }
    const startedAt = Date.now();
    const sample = await sampleInotify();
    expect(sample).not.toBeNull();
    expect(sample!.watchesUsed).toBeGreaterThanOrEqual(0);
    expect(sample!.instancesUsed).toBeGreaterThanOrEqual(0);
    expect(Date.now() - startedAt).toBeLessThan(INOTIFY_SCAN_DEADLINE_MS);
  }, 15_000);
});
