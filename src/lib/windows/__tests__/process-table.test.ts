/** PAN-8476: Windows has no `ps`. */
import { describe, expect, it, vi } from 'vitest';

import { parseWindowsProcesses, readWindowsProcesses } from '../process-table.js';

const row = (pid: number, ppid: number, started: string, args = '') => ({ pid, ppid, args, started });

describe('parseWindowsProcesses', () => {
  it('reads one process, and one without a command line', () => {
    expect(parseWindowsProcesses(JSON.stringify([row(4, 0, '')]))).toEqual([{ pid: 4, ppid: 0, args: '' }]);
  });

  it('keeps a parent that is older than its child', () => {
    const rows = parseWindowsProcesses(JSON.stringify([row(10, 1, '133000000000000001', 'bash.exe'), row(11, 10, '133000000000000002', 'node.exe "C:\\Jörg Test\\host.js"')]));
    expect(rows[1]).toEqual({ pid: 11, ppid: 10, args: 'node.exe "C:\\Jörg Test\\host.js"' });
  });

  it('drops a parent that is younger than its child: Windows gave its number away again', () => {
    const rows = parseWindowsProcesses(JSON.stringify([row(10, 1, '133000000000000009', 'bash.exe'), row(11, 10, '133000000000000002', 'obs64.exe')]));
    expect(rows[1]?.ppid).toBe(0);
  });
});

it('asks PowerShell without a window', async () => {
  const read = vi.fn(async () => ({ stdout: JSON.stringify([row(7, 0, '1', 'a')]), stderr: '' }));
  expect(await readWindowsProcesses(read)).toEqual([{ pid: 7, ppid: 0, args: 'a' }]);
  expect(read).toHaveBeenCalledWith(expect.stringMatching(/powershell\.exe$/), expect.arrayContaining(['-NonInteractive']), expect.objectContaining({ windowsHide: true }));
});
