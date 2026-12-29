/** PAN-7991: who counts as a user of a work folder. The lists are fakes; the process check runs against real processes. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { processesWithCwdUnder } from '../../process-cwd.js';
import { folderUse, type FolderUseDeps } from '../folder-use.js';

let folder: string;
let child: ChildProcess | null = null;
const NOBODY: FolderUseDeps = {
  conversationsIn: () => [], liveConversations: async () => new Set(), liveAgents: async () => new Set(),
  containers: async () => [], processes: async () => [], isEmptyServer: async () => false,
};
const use = (deps: Partial<FolderUseDeps> = {}) => folderUse(folder, 'PAN-1', { ...NOBODY, ...deps });

beforeEach(() => { folder = realpathSync(mkdtempSync(join(tmpdir(), 'folder-use-'))); });
afterEach(() => { child?.kill('SIGKILL'); child = null; rmSync(folder, { recursive: true, force: true }); });

describe('folderUse', () => {
  it('is null when nobody uses the folder', async () => {
    expect(await use()).toBeNull();
  });

  it('names a live conversation in the folder, not one that ended', async () => {
    const conversationsIn = () => [{ tmuxSession: 'conv-old' }, { tmuxSession: 'conv-new' }];
    expect(await use({ conversationsIn })).toBeNull();
    expect(await use({ conversationsIn, liveConversations: async () => new Set(['conv-new']) })).toBe('the conversation conv-new works in it');
    expect(await use({ conversationsIn, liveConversations: async () => null })).toBe('the live conversations cannot be listed');
  });

  it('names a live agent of the issue, not one of another issue', async () => {
    expect(await use({ liveAgents: async () => new Set(['agent-pan-10', 'conv-pan-1']) })).toBeNull();
    expect(await use({ liveAgents: async () => new Set(['agent-pan-10', 'test-pan-1']) })).toBe('the agent test-pan-1 is running');
    expect(await use({ liveAgents: async () => null })).toBe('the live agents cannot be listed');
  });

  it('counts a container, and a Docker that does not answer', async () => {
    expect(await use({ containers: async () => ['abc'] })).toBe('1 container(s) of its Docker stack exist');
    expect(await use({ containers: async () => { throw new Error('daemon is down\nmore'); } })).toBe('it cannot be told whether somebody uses it: daemon is down');
  });

  it('names a process that works in it, but not the empty tmux server of a test', async () => {
    const processes = async () => [{ pid: 7, args: 'tmux -L overdeck-1' }, { pid: 8, args: 'vim notes.txt' }];
    const isEmptyServer = async (args: string) => args.startsWith('tmux');
    expect(await use({ processes, isEmptyServer })).toBe('the process vim (8) works in it');
    expect(await use({ processes: async () => (await processes()).slice(0, 1), isEmptyServer })).toBeNull();
    expect(await use({ processes: async () => null })).toBe('the processes that work in it cannot be listed');
  });
});

describe('processesWithCwdUnder', () => {
  it('finds a process below the folder, also through a link to it', async () => {
    mkdirSync(join(folder, 'real', 'sub'), { recursive: true });
    symlinkSync(join(folder, 'real'), join(folder, 'link'));
    child = spawn('sleep', ['60'], { cwd: join(folder, 'real', 'sub'), stdio: 'ignore' });
    await once(child, 'spawn');
    expect(await processesWithCwdUnder(join(folder, 'link'))).toEqual([{ pid: child.pid, args: 'sleep 60' }]);
    expect(await processesWithCwdUnder(join(folder, 'gone'))).toBeNull();
  });

  it('reads lsof on macOS, also when lsof could not read every process', async () => {
    const calls: string[][] = [];
    const listing = `p10\ncnode\nfcwd\nn${folder}/sub\np11\nczsh\nfcwd\nn${folder}-other\np12\nczsh\nfcwd\nn${folder}\n`;
    const run = async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (file === 'lsof') throw Object.assign(new Error('exit 1'), { stdout: listing });
      if (args.at(-1) === '12') throw new Error('gone');
      return 'node server.js\n';
    };
    expect(await processesWithCwdUnder(folder, { platform: 'darwin', run })).toEqual([{ pid: 10, args: 'node server.js' }, { pid: 12, args: 'zsh' }]);
    expect(calls[0]).toEqual(['lsof', '-a', '-d', 'cwd', '-Fpcn']);
    expect(await processesWithCwdUnder(folder, { platform: 'darwin', run: async () => { throw new Error('no lsof'); } })).toBeNull();
  });
});
