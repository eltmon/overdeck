/** PAN-7379: the list of remote agents looks only into folders that can have changed. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const looks = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: (path: Parameters<typeof actual.existsSync>[0]) => { looks.paths.push(String(path)); return actual.existsSync(path); } };
});

const held = vi.hoisted(() => ({ next: null as { reached: () => void; until: Promise<void> } | null }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, access: async (path: string) => {
    const answer = actual.access(path);
    const hold = held.next;
    held.next = null;
    if (hold) {
      await answer.catch(() => undefined);
      hold.reached();
      await hold.until;
    }
    return answer;
  } };
});

import { noteAgentStateChange } from '../../agents/agent-state-changes.js';
import { listAgentStatesAsync } from '../../agents/agent-state-read.js';
import { _resetRemoteAgentFoldersForTests, listActiveRemoteAgentStates, recheckRemoteStateFiles, saveRemoteAgentState } from '../remote-agents.js';

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'agent-changes-'));
  process.env.OVERDECK_HOME = home;
  mkdirSync(join(home, 'agents'));
  _resetRemoteAgentFoldersForTests();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const save = (id: string, status: string) => saveRemoteAgentState({ id, issueId: 'PAN-1', location: 'remote', status, vmName: 'vm' } as never);
const listed = () => listActiveRemoteAgentStates().map((state) => state.id).sort();
const folder = (id: string) => mkdirSync(join(home, 'agents', id));

describe('listActiveRemoteAgentStates', () => {
  it('follows an agent that starts, ends and starts again in an old folder', () => {
    folder('agent-pan-1');
    expect(listed()).toEqual([]);
    save('agent-pan-1', 'running');
    expect(listed()).toEqual(['agent-pan-1']);
    save('agent-pan-1', 'stopped');
    expect(listed()).toEqual([]);
    save('agent-pan-1', 'starting');
    save('agent-pan-2', 'running');
    expect(listed()).toEqual(['agent-pan-1', 'agent-pan-2']);
    rmSync(join(home, 'agents', 'agent-pan-2'), { recursive: true });
    expect(listed()).toEqual(['agent-pan-1']);
  });

  it('reads a known file each time, so a rewrite in place needs no note', () => {
    save('agent-pan-1', 'running');
    expect(listed()).toEqual(['agent-pan-1']);
    writeFileSync(join(home, 'agents', 'agent-pan-1', 'remote-state.json'), JSON.stringify({ id: 'agent-pan-1', location: 'remote', status: 'stopped' }));
    expect(listed()).toEqual([]);
  });

  it('looks into no folder without a remote state file a second time', () => {
    for (let n = 0; n < 200; n += 1) folder(`agent-pan-${n}`);
    save('agent-pan-0', 'running');
    expect(listed()).toEqual(['agent-pan-0']);
    looks.paths.length = 0;
    expect(listed()).toEqual(['agent-pan-0']);
    expect(looks.paths).toEqual([join(home, 'agents', 'agent-pan-0', 'remote-state.json')]);
  });

  it('sees a note that the list of agents has read before', async () => {
    folder('agent-pan-1');
    expect(listed()).toEqual([]);
    await listAgentStatesAsync();
    save('agent-pan-1', 'running');
    await listAgentStatesAsync();
    expect(listed()).toEqual(['agent-pan-1']);
  });

  it('keeps an agent that was saved while the full look waited for its answer', async () => {
    folder('agent-pan-1');
    expect(listed()).toEqual([]);
    let release!: () => void;
    const until = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { held.next = { reached: resolve, until }; });
    const look = recheckRemoteStateFiles(['agent-pan-1']);
    await reached;
    save('agent-pan-1', 'running');
    expect(listed()).toEqual(['agent-pan-1']);
    release();
    await look;
    expect(listed()).toEqual(['agent-pan-1']);
    expect(listed()).toEqual(['agent-pan-1']);
  });

  it('is empty without an agents folder, and ignores a note about a missing one', () => {
    rmSync(join(home, 'agents'), { recursive: true });
    expect(listed()).toEqual([]);
    noteAgentStateChange('agent-pan-1');
    expect(listed()).toEqual([]);
    expect(existsSync(join(home, 'agents'))).toBe(false);
  });
});
