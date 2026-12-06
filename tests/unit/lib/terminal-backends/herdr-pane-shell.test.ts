/**
 * PAN-5842: `readPaneShellOrigin` answers whether a Herdr pane's shell was
 * restored (started within RESTORE_WINDOW_MS of its parent) and whether it
 * has children, from fake Herdr and fake /proc reads. Any failure is null.
 */
import { describe, expect, it } from 'vitest';

import { parseProcStat, readPaneShellOrigin, readPaneShellPid } from '../../../../src/lib/terminal-backends/herdr-pane-shell.js';

const SERVER_PID = 2113;
const SHELL_PID = 2244;

/** A /proc/<pid>/stat line; field 4 is ppid, field 22 is starttime. */
function statLine(pid: number, comm: string, ppid: number, startTicks: number): string {
  const rest = [
    'S', String(ppid), '2244', '2244', '34816', '2244', '4194560', '1000', '0', '0', '0',
    '3', '1', '0', '0', '20', '0', '1', '0', String(startTicks), '9000000', '1200',
  ];
  return `${pid} (${comm}) ${rest.join(' ')}\n`;
}

function fakeApi(processInfo: Record<string, unknown> | Error) {
  const calls: { method: string; params: Record<string, unknown>; options: unknown }[] = [];
  return {
    calls,
    async call<T>(method: string, params: Record<string, unknown>, options?: unknown): Promise<T> {
      calls.push({ method, params, options });
      if (processInfo instanceof Error) throw processInfo;
      return processInfo as T;
    },
  };
}

function fakeProc(files: Record<string, string>) {
  return async (path: string): Promise<string> => {
    const text = files[path];
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return text;
  };
}

function procFor(shellStartTicks: number, children = ''): Record<string, string> {
  return {
    [`/proc/${SERVER_PID}/stat`]: statLine(SERVER_PID, 'herdr', 1, 50_000),
    [`/proc/${SHELL_PID}/stat`]: statLine(SHELL_PID, 'bash', SERVER_PID, shellStartTicks),
    [`/proc/${SHELL_PID}/task/${SHELL_PID}/children`]: children,
  };
}

const shellInfo = { process_info: { shell_pid: SHELL_PID } };

describe('readPaneShellOrigin', () => {
  it('marks a shell started 8 s after its server as restored with no children', async () => {
    const api = fakeApi(shellInfo);
    const origin = await readPaneShellOrigin('w8G:p1', api, { readText: fakeProc(procFor(50_800)) });
    expect(origin).toEqual({ restored: true, hasChildren: false });
    expect(api.calls).toEqual([
      { method: 'pane.process_info', params: { pane_id: 'w8G:p1' }, options: { timeoutMs: 2_000 } },
    ]);
  });

  it('marks a shell started 10 minutes after its server as not restored', async () => {
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi(shellInfo), {
      readText: fakeProc(procFor(50_000 + 600 * 100)),
    });
    expect(origin.restored).toBe(false);
  });

  it('marks a shell that started before its parent as not restored', async () => {
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi(shellInfo), {
      readText: fakeProc(procFor(49_000)),
    });
    expect(origin.restored).toBe(false);
  });

  it('reports hasChildren true when the children file lists a pid', async () => {
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi(shellInfo), {
      readText: fakeProc(procFor(50_800, '3301 ')),
    });
    expect(origin).toEqual({ restored: true, hasChildren: true });
  });

  it('answers null for both when process_info has no shell_pid', async () => {
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi({ process_info: {} }), {
      readText: fakeProc(procFor(50_800)),
    });
    expect(origin).toEqual({ restored: null, hasChildren: null });
  });

  it('answers null for both when process_info throws', async () => {
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi(new Error('pane_not_found')), {
      readText: fakeProc(procFor(50_800)),
    });
    expect(origin).toEqual({ restored: null, hasChildren: null });
  });

  it('answers null when /proc is unreadable', async () => {
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi(shellInfo), {
      readText: async () => {
        throw new Error('EACCES');
      },
    });
    expect(origin).toEqual({ restored: null, hasChildren: null });
  });

  it('answers restored null when only the parent stat is unreadable', async () => {
    const files = procFor(50_800);
    delete files[`/proc/${SERVER_PID}/stat`];
    const origin = await readPaneShellOrigin('w8G:p1', fakeApi(shellInfo), { readText: fakeProc(files) });
    expect(origin).toEqual({ restored: null, hasChildren: false });
  });
});

describe('readPaneShellPid', () => {
  it('returns the shell pid and calls pane.process_info with the pane id and default timeout', async () => {
    const api = fakeApi(shellInfo);
    const pid = await readPaneShellPid('w1:p1', api);
    expect(pid).toBe(SHELL_PID);
    expect(api.calls).toEqual([
      { method: 'pane.process_info', params: { pane_id: 'w1:p1' }, options: { timeoutMs: 2_000 } },
    ]);
  });

  it('returns null for a missing shell_pid', async () => {
    const pid = await readPaneShellPid('w1:p1', fakeApi({ process_info: {} }));
    expect(pid).toBeNull();
  });

  it('returns null for a shell_pid of 0', async () => {
    const pid = await readPaneShellPid('w1:p1', fakeApi({ process_info: { shell_pid: 0 } }));
    expect(pid).toBeNull();
  });

  it('returns null for a negative shell_pid', async () => {
    const pid = await readPaneShellPid('w1:p1', fakeApi({ process_info: { shell_pid: -1 } }));
    expect(pid).toBeNull();
  });

  it('returns null for a non-integer shell_pid', async () => {
    const pid = await readPaneShellPid('w1:p1', fakeApi({ process_info: { shell_pid: 1.5 } }));
    expect(pid).toBeNull();
  });

  it('returns null when the api call rejects', async () => {
    const pid = await readPaneShellPid('w1:p1', fakeApi(new Error('pane_not_found')));
    expect(pid).toBeNull();
  });
});

describe('parseProcStat', () => {
  it('parses ppid and starttime after the last ) when comm contains ") ("', () => {
    expect(parseProcStat(statLine(4242, 'odd) (name', 2113, 123_456))).toEqual({ ppid: 2113, startTicks: 123_456 });
  });

  it('returns null for a malformed line', () => {
    expect(parseProcStat('garbage')).toBeNull();
    expect(parseProcStat('12 (bash) S 1')).toBeNull();
  });
});
