/**
 * PAN-6136 WI-4 (D-6, D-10): the peer rule's coalesced fresh scans. Uses a mutable fake /proc and
 * counts scans as reads of the roots directory; reads no real /proc and no real roots.
 */
import { describe, expect, it } from 'vitest';

import type { ProcFs } from '../../../lib/agent-isolation/roots.js';
import { createIsolatedSocketScanner, isSocketMarkedIsolated, markIsolatedPeer } from '../isolated-peer.js';

const ROOTS_DIR = '/home/isolation/roots';
const ROOT_RECORD = `${ROOTS_DIR}/agent-pan-1.json`;

const stat = (pid: number, start: string) => `${pid} (bash (x) y) S 1 ${pid} ${pid} 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 ${start} 1000 100`;
// Client 127.0.0.1:40000 -> server 127.0.0.1:3011, inode 777; the server end has inode 778.
const TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0100007F:9C40 0100007F:0BC3 01 00000000:00000000 00:00000000 00000000  1000        0 777 1 0',
  '   1: 0100007F:0BC3 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 778 1 0',
].join('\n');
const CONN = { remoteAddress: '127.0.0.1', remotePort: 40000, localAddress: '127.0.0.1', localPort: 3011 };

interface MutableFs extends ProcFs {
  files: Map<string, string>;
  links: Map<string, string>;
  reads: string[];
  /** Reads of the roots directory: one per scan. */
  scans: () => number;
  /** Holds every roots-directory read until `release`; `started` resolves on the first held read. */
  hold: () => { started: Promise<void>; release: () => void };
}

/** A fake /proc and roots dir whose files and links may change between scans. */
function mutableFs(): MutableFs {
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  const reads: string[] = [];
  let gate: { onRead: () => void; open: Promise<void> } | null = null;
  const missing = (path: string) => Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
  const children = (dir: string): string[] => {
    const names = new Set<string>();
    for (const path of [...files.keys(), ...links.keys()]) {
      if (path.startsWith(`${dir}/`)) names.add(path.slice(dir.length + 1).split('/')[0]!);
    }
    return [...names];
  };
  return {
    files,
    links,
    reads,
    procRoot: '/proc',
    rootsDir: () => ROOTS_DIR,
    scans: () => reads.filter((path) => path === ROOTS_DIR).length,
    hold: () => {
      let onRead = () => {};
      let release = () => {};
      const started = new Promise<void>((resolve) => { onRead = resolve; });
      const open = new Promise<void>((resolve) => { release = resolve; });
      gate = { onRead, open };
      return { started, release };
    },
    readFile: async (path) => {
      reads.push(path);
      const text = files.get(path);
      if (text === undefined) throw missing(path);
      return text;
    },
    readdir: async (path) => {
      reads.push(path);
      if (path === ROOTS_DIR && gate) {
        gate.onRead();
        await gate.open;
      }
      const entries = children(path);
      if (entries.length === 0) throw missing(path);
      return entries;
    },
    readlink: async (path) => {
      reads.push(path);
      const link = links.get(path);
      if (link === undefined) throw missing(path);
      return link;
    },
    unlink: async (path) => {
      files.delete(path);
    },
  };
}

/** Registers root pid 100 (children 200 → 300) and lets `ownerPid` hold the client end, inode 777. */
function addTree(fs: MutableFs, ownerPid: number): void {
  fs.files.set(ROOT_RECORD, JSON.stringify({ pid: 100, startTime: 5000 }));
  fs.files.set('/proc/100/stat', stat(100, '5000'));
  fs.files.set('/proc/100/task/100/children', '200');
  fs.files.set('/proc/200/task/200/children', '300');
  fs.files.set('/proc/300/task/300/children', '');
  fs.links.set('/proc/100/fd/0', '/dev/null');
  fs.links.set(`/proc/${ownerPid}/fd/3`, 'socket:[777]');
}

const newSocket = () => ({ ...CONN });

describe('coalesced peer-rule scans', () => {
  it('runs exactly one scan for a burst of new connections while idle', async () => {
    const fs = mutableFs();
    fs.files.set('/proc/net/tcp', TCP);
    addTree(fs, 300);
    const sockets = Array.from({ length: 20 }, newSocket);
    const verdicts = await Promise.all(sockets.map((socket) => markIsolatedPeer(socket, fs)));
    expect(fs.scans()).toBe(1);
    expect(verdicts).toEqual(Array.from({ length: 20 }, () => true));
    expect(sockets.every((socket) => isSocketMarkedIsolated(socket))).toBe(true);
  });

  it('runs one more scan for connections that arrive while a scan is running', async () => {
    const fs = mutableFs();
    fs.files.set('/proc/net/tcp', TCP);
    addTree(fs, 300);
    const { started, release } = fs.hold();
    const first = markIsolatedPeer(newSocket(), fs);
    await started; // the scan has made its first read: it is running, not merely scheduled
    const later = Array.from({ length: 20 }, () => markIsolatedPeer(newSocket(), fs));
    release();
    const verdicts = await Promise.all([first, ...later]);
    expect(fs.scans()).toBe(2);
    expect(verdicts).toHaveLength(21);
    expect(verdicts.every((verdict) => verdict)).toBe(true);
  });

  it('gives a connection that arrives after a negative scan a new scan, not the stale verdict', async () => {
    const fs = mutableFs();
    fs.files.set('/proc/net/tcp', TCP);
    expect(await markIsolatedPeer(newSocket(), fs)).toBe(false);
    expect(fs.scans()).toBe(1);
    addTree(fs, 300);
    expect(await markIsolatedPeer(newSocket(), fs)).toBe(true);
    expect(fs.scans()).toBe(2);
  });

  it('marks every waiting connection isolated when the lookup fails, and does not reuse the failure', async () => {
    const fs = mutableFs();
    addTree(fs, 900); // the connection's owner is outside the tree, so a working lookup answers false
    fs.files.set('/proc/900/task/900/children', '');
    const failed = [newSocket(), newSocket()];
    expect(await Promise.all(failed.map((socket) => markIsolatedPeer(socket, fs)))).toEqual([true, true]);
    expect(failed.every((socket) => isSocketMarkedIsolated(socket))).toBe(true);
    const scansAfterFailure = fs.scans();
    fs.files.set('/proc/net/tcp', TCP);
    expect(await markIsolatedPeer(newSocket(), fs)).toBe(false);
    expect(fs.scans()).toBeGreaterThan(scansAfterFailure);
  });

  it('rejects every caller of a failed scan and runs a new scan for the next caller', async () => {
    let calls = 0;
    const scanner = createIsolatedSocketScanner(() => {
      calls++;
      return Promise.reject(new Error('x'));
    });
    const results = await Promise.allSettled([scanner.fresh(), scanner.fresh()]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(calls).toBe(1);
    await expect(scanner.fresh()).rejects.toThrow('x');
    expect(calls).toBe(2);
  });

  it('reads no /proc path when no root is registered', async () => {
    const fs = mutableFs();
    fs.files.set('/proc/net/tcp', TCP);
    const verdicts = await Promise.all(Array.from({ length: 5 }, () => markIsolatedPeer(newSocket(), fs)));
    expect(verdicts).toEqual([false, false, false, false, false]);
    expect(fs.reads.filter((path) => path.startsWith('/proc'))).toEqual([]);
  });
});
