import { exec } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { freemem, platform, totalmem } from 'node:os';
import { promisify } from 'node:util';

import {
  computeDarwinAvailableMemoryBytes,
  parseDarwinPressureLevel,
  parseDarwinSwapUsage,
  type DarwinMemoryPressureLevel,
} from '../../../lib/system-health/darwin.js';

const execAsync = promisify(exec);
const KB = 1024;

export interface ProcMemorySnapshot {
  memTotal: number;
  /** PAN-7076: null when macOS or Windows gave no usable reading: unknown, neither none nor plenty. Linux always has a number. */
  memAvailable: number | null;
  /** PAN-8335: these four are null on Windows, where the page file is not read. */
  swapTotal: number | null;
  swapFree: number | null;
  committedAs: number | null;
  commitLimit: number | null;
  psiSomeAvg10: number | null;
  psiFullAvg10: number | null;
  /** PAN-4267: macOS's own kernel pressure level — the governor's macOS stall signal. */
  macPressureLevel: DarwinMemoryPressureLevel | null;
  /** PAN-4267: macOS allocates swap on demand, so a low free-swap share isn't pressure there. */
  swapGrowsOnDemand: boolean;
}

export function parseMemoryPsi(content: string): {
  someAvg10: number | null;
  fullAvg10: number | null;
} {
  let someAvg10: number | null = null;
  let fullAvg10: number | null = null;

  for (const line of content.split('\n')) {
    const match = line.match(/^(some|full)\s+.*\bavg10=([^\s]+)/);
    if (!match) continue;
    const value = Number(match[2]);
    if (!Number.isFinite(value) || value < 0) continue;
    if (match[1] === 'some') someAvg10 = value;
    if (match[1] === 'full') fullAvg10 = value;
  }

  return { someAvg10, fullAvg10 };
}

async function readProcMemoryLinux(): Promise<ProcMemorySnapshot> {
  const content = await readFile('/proc/meminfo', 'utf-8');
  const values = new Map<string, number>();

  for (const line of content.split('\n')) {
    const match = line.match(/^(\w+):\s+(\d+)\s+kB$/);
    if (match) values.set(match[1] ?? '', Number(match[2] ?? '0') * KB);
  }

  let psiSomeAvg10: number | null = null;
  let psiFullAvg10: number | null = null;
  try {
    const psi = parseMemoryPsi(await readFile('/proc/pressure/memory', 'utf-8'));
    psiSomeAvg10 = psi.someAvg10;
    psiFullAvg10 = psi.fullAvg10;
  } catch { /* PSI is unavailable on older or restricted Linux hosts */ }

  return {
    memTotal: values.get('MemTotal') ?? 0,
    memAvailable: values.get('MemAvailable') ?? values.get('MemFree') ?? 0,
    swapTotal: values.get('SwapTotal') ?? 0,
    swapFree: values.get('SwapFree') ?? 0,
    committedAs: values.get('Committed_AS') ?? 0,
    commitLimit: values.get('CommitLimit') ?? 0,
    psiSomeAvg10,
    psiFullAvg10,
    macPressureLevel: null,
    swapGrowsOnDemand: false,
  };
}

/** One macOS command's output, or null when it failed or did not answer in 5 s. */
async function darwinOutput(command: string): Promise<string | null> {
  try {
    const { stdout } = await execAsync(command, { encoding: 'utf-8', timeout: 5_000, killSignal: 'SIGKILL' });
    return stdout;
  } catch {
    return null;
  }
}

async function readProcMemoryDarwin(): Promise<ProcMemorySnapshot> {
  const memTotal = totalmem();
  // PAN-7076: together, so a paging Mac delays one reading by 5 s, not 15.
  const [vmStatOutput, swapOutput, pressureLevelOutput] = await Promise.all([
    darwinOutput('vm_stat'),
    darwinOutput('sysctl -n vm.swapusage'),
    darwinOutput('sysctl -n kern.memorystatus_vm_pressure_level'),
  ]);
  const swapUsage = swapOutput == null ? null : parseDarwinSwapUsage(swapOutput);

  return {
    memTotal,
    memAvailable: computeDarwinAvailableMemoryBytes(vmStatOutput, memTotal),
    swapTotal: swapUsage?.totalBytes ?? 0,
    swapFree: swapUsage?.freeBytes ?? 0,
    committedAs: 0,
    commitLimit: 0,
    psiSomeAvg10: null,
    psiFullAvg10: null,
    // PAN-4267: the kernel's own pressure level is the governor's macOS stall
    // signal — macOS swap is allocated on demand, so a low free-swap share on
    // its own is not pressure (see swapGrowsOnDemand in memory-governor.ts).
    macPressureLevel: pressureLevelOutput == null ? null : parseDarwinPressureLevel(pressureLevelOutput),
    swapGrowsOnDemand: true,
  };
}

/**
 * PAN-8335: the reading of Windows, from the total and free memory that
 * `GlobalMemoryStatusEx` reports through libuv. libuv returns 0 when that call
 * fails, so a 0 is an unknown reading, never critical memory.
 */
export function windowsMemorySnapshot(totalBytes: number, freeBytes: number): ProcMemorySnapshot {
  return {
    memTotal: totalBytes,
    memAvailable: totalBytes > 0 && freeBytes > 0 ? freeBytes : null,
    swapTotal: null,
    swapFree: null,
    committedAs: null,
    commitLimit: null,
    psiSomeAvg10: null,
    psiFullAvg10: null,
    macPressureLevel: null,
    swapGrowsOnDemand: true,
  };
}

export async function readProcMemory(): Promise<ProcMemorySnapshot> {
  const os = platform();
  if (os === 'darwin') return readProcMemoryDarwin();
  if (os === 'win32') return windowsMemorySnapshot(totalmem(), freemem());
  return readProcMemoryLinux();
}
