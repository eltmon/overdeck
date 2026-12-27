/** PAN-7379: the list of remote agents looks only into folders that can have changed. */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const looks = vi.hoisted(() => ({ paths: [] as string[], reads: [] as string[] }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => { looks.paths.push(String(path)); return actual.existsSync(path); },
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => { looks.reads.push(String(args[0])); return actual.readdirSync(...args); }) as typeof actual.readdirSync,
  };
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

import { eventually } from '../../../../tests/helpers/eventually.js';
import { agentStateChangesFile, noteAgentStateChange } from '../../agents/agent-state-changes.js';
import { listAgentStatesAsync } from '../../agents/agent-state-read.js';
import { _resetRemoteAgentFoldersForTests, primeRemoteAgentFolders, recheckRemoteStateFiles } from '../remote-agent-folders.js';
import { checkRemoteSpendCap, listActiveRemoteAgentStates, saveRemoteAgentState } from '../remote-agents.js';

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
const stateFile = (id: string) => join(home, 'agents', id, 'remote-state.json');
const writeWithoutNote = (id: string) =>
  writeFileSync(stateFile(id), JSON.stringify({ id, issueId: 'PAN-1', location: 'remote', status: 'running', vmName: 'vm' }));
/** The next `access` gives its answer only after `release`. */
const holdNextAnswer = () => {
  let release!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { held.next = { reached: resolve, until }; });
  return { reached, release };
};
const secondAgentAllowed = () => checkRemoteSpendCap(
  { remote: { max_concurrent_agents: 1 } },
  { countFlyMachines: () => 0, countSpriteMachines: () => 0 },
).allowed;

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
    const { reached, release } = holdNextAnswer();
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

describe('primeRemoteAgentFolders', () => {
  it('the first look asks nothing synchronously, and the first list opens only remote state files', async () => {
    for (let n = 0; n < 200; n += 1) folder(`agent-pan-${n}`);
    writeWithoutNote('agent-pan-7');
    looks.paths.length = 0;
    looks.reads.length = 0;
    await primeRemoteAgentFolders();
    expect(listed()).toEqual(['agent-pan-7']);
    expect(looks.reads).toEqual([]);
    expect(looks.paths).toEqual([stateFile('agent-pan-7')]);
  });

  // One folder, because the hook holds only one answer of the up to 16 that are asked at a time.
  it('an agent saved while the first look waits is listed and counts for the spend cap', async () => {
    folder('agent-pan-1');
    const { reached, release } = holdNextAnswer();
    const look = primeRemoteAgentFolders();
    await reached;
    save('agent-pan-1', 'running');
    expect(listed()).toEqual(['agent-pan-1']);
    expect(secondAgentAllowed()).toBe(false);
    release();
    await look;
    expect(listed()).toEqual(['agent-pan-1']);
    expect(secondAgentAllowed()).toBe(false);
  });

  it('a list during the first look is complete, and the late answer changes nothing', async () => {
    folder('agent-pan-1');
    const { reached, release } = holdNextAnswer();
    const look = primeRemoteAgentFolders();
    await reached;
    writeWithoutNote('agent-pan-1');
    expect(listed()).toEqual(['agent-pan-1']);
    release();
    await look;
    expect(listed()).toEqual(['agent-pan-1']);
  });

  it('keeps nothing when there is no agents folder', async () => {
    rmSync(join(home, 'agents'), { recursive: true });
    await primeRemoteAgentFolders();
    mkdirSync(join(home, 'agents'));
    folder('agent-pan-1');
    writeWithoutNote('agent-pan-1');
    expect(listed()).toEqual(['agent-pan-1']);
  });

  it('a replaced notes file leads to no synchronous look into every folder', async () => {
    for (let n = 0; n < 20; n += 1) folder(`agent-pan-${n}`);
    save('agent-pan-1', 'running');
    expect(listed()).toEqual(['agent-pan-1']);
    writeWithoutNote('agent-pan-2');
    writeFileSync(`${agentStateChangesFile()}.new`, '');
    renameSync(`${agentStateChangesFile()}.new`, agentStateChangesFile());
    looks.paths.length = 0;
    expect(listed()).toEqual(['agent-pan-1']);
    expect(looks.paths).toEqual([stateFile('agent-pan-1')]);
    await eventually(() => expect(listed()).toEqual(['agent-pan-1', 'agent-pan-2']));
  });
});
