/** PAN-8476: the processes of a conversation on Windows. */
import { join } from 'node:path';

import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  windows: vi.fn(async () => [{ pid: 7, ppid: 0, args: 'a' }]),
  execFileRead: vi.fn(async () => ({ stdout: ' 8 1 b\n', stderr: '' })),
}));
vi.mock('../../windows/process-table.js', () => ({ readWindowsProcesses: mocks.windows }));
vi.mock('../../spawn-helper/client.js', async (importOriginal) => ({ ...(await importOriginal<object>()), execFileRead: mocks.execFileRead }));

const { conversationRuntimeRootPids, readProcessTable } = await import('../conversation-processes.js');
const { getOverdeckHome } = await import('../../paths.js');

beforeEach(() => vi.clearAllMocks());

it('never starts ps on Windows', async () => {
  expect(await readProcessTable('win32')).toEqual([{ pid: 7, ppid: 0, args: 'a' }]);
  expect(mocks.execFileRead).not.toHaveBeenCalled();
});

it('starts ps elsewhere', async () => {
  expect(await readProcessTable('darwin')).toEqual([{ pid: 8, ppid: 1, args: 'b' }]);
  expect(mocks.windows).not.toHaveBeenCalled();
});

it.each(['/', '\\'])('finds the launcher of this conversation only, written with %s', (slash) => {
  const launcher = (session: string) => join(getOverdeckHome(), 'conversations', session, 'launcher.sh').replaceAll('/', slash);
  const rows = [
    { pid: 101, ppid: 1, args: `bash.exe ${launcher('conv-a')}` },
    { pid: 103, ppid: 1, args: `"C:\\Program Files\\Git\\bin\\bash.exe" --login "${launcher('conv-a')}"` },
    { pid: 104, ppid: 1, args: `notepad.exe ${launcher('conv-a')}` }, // the person reads the file
    { pid: 102, ppid: 1, args: `bash.exe ${launcher('conv-b')}` },
  ];
  const conv = { tmuxSession: 'conv-a', claudeSessionId: null } as unknown as Parameters<typeof conversationRuntimeRootPids>[0];
  expect(conversationRuntimeRootPids(conv, rows, [], undefined, 'win32')).toEqual([101, 103]);
});
