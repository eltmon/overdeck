/** PAN-7379: the full look finds the changes that left no note. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const names = vi.hoisted(() => ({ fake: null as string[] | null, checked: [] as string[][] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: (async (...args: Parameters<typeof actual.readdir>) => names.fake ? [...names.fake] : actual.readdir(...args)) as typeof actual.readdir };
});
vi.mock('../../../../lib/agents/agent-state-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents/agent-state-read.js')>();
  return { ...actual, recheckAgentStateFiles: async (list: readonly string[]) => { names.checked.push([...list]); if (!names.fake) await actual.recheckAgentStateFiles(list); } };
});

import { AGENT_STATE_CHANGES_MAX_BYTES, agentStateChangesFile } from '../../../../lib/agents/agent-state-changes.js';
import { _resetAgentStateReadCacheForTests, listAgentStatesAsync } from '../../../../lib/agents/agent-state-read.js';
import { _resetRemoteAgentFoldersForTests } from '../../../../lib/remote/remote-agent-folders.js';
import { listActiveRemoteAgentStates, saveRemoteAgentState } from '../../../../lib/remote/remote-agents.js';
import { agentStateFullLookStep, FULL_LOOK_STEP_MS, startAgentStateFullLook, stopAgentStateFullLook } from '../agent-state-full-look.js';

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'agent-changes-'));
  process.env.OVERDECK_HOME = home;
  mkdirSync(join(home, 'agents'));
  names.fake = null;
  names.checked = [];
  _resetAgentStateReadCacheForTests();
  _resetRemoteAgentFoldersForTests();
});

afterEach(() => {
  stopAgentStateFullLook();
  vi.useRealTimers();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const writeWithoutNote = (id: string, file: string, value: object) => {
  mkdirSync(join(home, 'agents', id), { recursive: true });
  writeFileSync(join(home, 'agents', id, file), JSON.stringify({ id, issueId: 'PAN-1', startedAt: 'x', workspace: '/w', role: 'work', ...value }));
};

describe('the full look', () => {
  it('finds a changed, a deleted and a new state file of ended agents', async () => {
    for (const id of ['agent-pan-1', 'agent-pan-2', 'agent-pan-3']) writeWithoutNote(id, 'state.json', { status: 'stopped', model: 'old' });
    mkdirSync(join(home, 'agents', 'agent-pan-4'));
    expect(await listAgentStatesAsync()).toHaveLength(3);
    writeWithoutNote('agent-pan-1', 'state.json', { status: 'running', model: 'resumed by an older program' });
    rmSync(join(home, 'agents', 'agent-pan-2', 'state.json'));
    writeWithoutNote('agent-pan-4', 'state.json', { status: 'stopped', model: 'new' });
    const list = async () => (await listAgentStatesAsync()).map((state) => `${state.id} ${state.status}`).sort();
    expect(await list()).toEqual(['agent-pan-1 stopped', 'agent-pan-2 stopped', 'agent-pan-3 stopped']);
    await agentStateFullLookStep();
    expect(await list()).toEqual(['agent-pan-1 running', 'agent-pan-3 stopped', 'agent-pan-4 stopped']);
  });

  it('finds a remote state file that appeared or went away in an old folder', async () => {
    mkdirSync(join(home, 'agents', 'agent-pan-1'));
    expect(listActiveRemoteAgentStates()).toEqual([]);
    writeWithoutNote('agent-pan-1', 'remote-state.json', { location: 'remote', status: 'running' });
    expect(listActiveRemoteAgentStates()).toEqual([]);
    await agentStateFullLookStep();
    expect(listActiveRemoteAgentStates().map((state) => state.id)).toEqual(['agent-pan-1']);
    rmSync(join(home, 'agents', 'agent-pan-1', 'remote-state.json'));
    await agentStateFullLookStep();
    expect(listActiveRemoteAgentStates()).toEqual([]);
  });

  it('goes through 8,300 folders within 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    names.fake = Array.from({ length: 8_300 }, (_, n) => `a-${n}`);
    startAgentStateFullLook({ ownsNotes: true });
    for (let ms = 0; ms < 5 * 60_000; ms += FULL_LOOK_STEP_MS) {
      await vi.advanceTimersByTimeAsync(FULL_LOOK_STEP_MS);
      // The step reads real files; it sets the next timer when it is done.
      while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    expect(new Set(names.checked.flat()).size).toBe(8_300);
    expect(Math.max(...names.checked.map((list) => list.length))).toBeLessThanOrEqual(200);
  });

  it('replaces a note file that became large while the dashboard runs, also in the middle of a round', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    writeWithoutNote('agent-pan-1', 'state.json', { status: 'stopped', model: 'm' });
    startAgentStateFullLook({ ownsNotes: true });
    appendFileSync(agentStateChangesFile(), 'x'.repeat(AGENT_STATE_CHANGES_MAX_BYTES + 1));
    await vi.advanceTimersByTimeAsync(FULL_LOOK_STEP_MS);
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    expect(statSync(agentStateChangesFile()).size).toBe(0);
    expect(await listAgentStatesAsync()).toHaveLength(1);
  });

  it('replaces a large note file at the start, and every agent is still listed', async () => {
    for (const id of ['agent-pan-1', 'agent-pan-2']) writeWithoutNote(id, 'state.json', { status: 'stopped', model: 'm' });
    appendFileSync(agentStateChangesFile(), 'x'.repeat(AGENT_STATE_CHANGES_MAX_BYTES + 1));
    expect(await listAgentStatesAsync()).toHaveLength(2);
    startAgentStateFullLook({ ownsNotes: false });
    expect(statSync(agentStateChangesFile()).size).toBeGreaterThan(AGENT_STATE_CHANGES_MAX_BYTES);
    stopAgentStateFullLook();
    startAgentStateFullLook({ ownsNotes: true });
    expect(statSync(agentStateChangesFile()).size).toBe(0);
    expect(await listAgentStatesAsync()).toHaveLength(2);
  });

  it('an agent saved right after the dashboard replaced the notes is listed at once', () => {
    mkdirSync(join(home, 'agents', 'agent-pan-1'));
    appendFileSync(agentStateChangesFile(), 'x'.repeat(AGENT_STATE_CHANGES_MAX_BYTES + 1));
    // The reader now knows the file that is about to be replaced.
    expect(listActiveRemoteAgentStates()).toEqual([]);
    startAgentStateFullLook({ ownsNotes: true });
    expect(statSync(agentStateChangesFile()).size).toBe(0);
    saveRemoteAgentState({ id: 'agent-pan-1', issueId: 'PAN-1', location: 'remote', status: 'running', vmName: 'vm' } as never);
    expect(listActiveRemoteAgentStates().map((state) => state.id)).toEqual(['agent-pan-1']);
  });
});
