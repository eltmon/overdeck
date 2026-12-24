/**
 * PAN-3920 review: the Agents Directory scans agent states asynchronously,
 * skips conversation dirs before reading, and tolerates a state.json that
 * vanished between readdir and read (agent GC) instead of failing the build.
 *
 * PAN-6440: parsed states are cached by (mtimeMs, size), the directory is re-listed when its mtime
 * changes, and callers get copies they can change at the top level.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsReads = vi.hoisted(() => ({ readFile: 0 }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      fsReads.readFile += 1;
      return actual.readFile(...args);
    }) as typeof actual.readFile,
  };
});

import { _resetAgentStateReadCacheForTests, listAgentStatesAsync, listAgentStatesSync } from '../../../../src/lib/agents/agent-state-read.js';

let home: string;
let previousHome: string | undefined;

function writeState(id: string, state: Record<string, unknown> | null): void {
  mkdirSync(join(home, 'agents', id), { recursive: true });
  if (state) writeFileSync(join(home, 'agents', id, 'state.json'), JSON.stringify(state));
}

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'agent-state-async-'));
  process.env.OVERDECK_HOME = home;
  _resetAgentStateReadCacheForTests();
  fsReads.readFile = 0;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('listAgentStatesAsync', () => {
  it('reads every agent state, skipping names before reading and dirs with no state.json', async () => {
    writeState('agent-pan-1', { id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', model: 'm', status: 'running', startedAt: 'x', workspace: '/w' });
    writeState('conv-flywheel', { id: 'conv-flywheel', role: 'work', model: 'm', status: 'running', startedAt: 'x', workspace: '/w' });
    writeState('agent-pan-2', null); // removed mid-scan
    writeState('agent-pan-3', { id: 'agent-pan-3', model: 'm' }); // roleless: invisible

    const states = await listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') });
    expect(states.map((state) => state.id)).toEqual(['agent-pan-1']);
  });

  it('answers [] when the agents directory does not exist', async () => {
    expect(await listAgentStatesAsync()).toEqual([]);
  });
});

describe('listAgentStatesAsync cache (PAN-6440)', () => {
  const state = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, issueId: 'PAN-1', role: 'work', model: 'm', status: 'running', startedAt: 'x', workspace: '/w', ...extra });

  it('reuses parsed states while files are unchanged', async () => {
    writeState('agent-pan-1', state('agent-pan-1'));
    writeState('agent-pan-2', state('agent-pan-2'));
    const first = await listAgentStatesAsync();
    const readsAfterFirst = fsReads.readFile;
    expect(readsAfterFirst).toBe(2);
    const second = await listAgentStatesAsync();
    expect(second).toEqual(first);
    expect(fsReads.readFile).toBe(readsAfterFirst);
  });

  it('rereads a rewritten state.json on the next call', async () => {
    writeState('agent-pan-1', state('agent-pan-1'));
    expect((await listAgentStatesAsync())[0]?.status).toBe('running');
    writeState('agent-pan-1', state('agent-pan-1', { status: 'stopped-longer' }));
    expect((await listAgentStatesAsync())[0]?.status).toBe('stopped-longer');
  });

  it('shows a new agent directory and drops a deleted one on the next call', async () => {
    writeState('agent-pan-1', state('agent-pan-1'));
    expect((await listAgentStatesAsync()).map((s) => s.id)).toEqual(['agent-pan-1']);
    writeState('agent-pan-2', state('agent-pan-2'));
    expect((await listAgentStatesAsync()).map((s) => s.id).sort()).toEqual(['agent-pan-1', 'agent-pan-2']);
    rmSync(join(home, 'agents', 'agent-pan-1'), { recursive: true, force: true });
    expect((await listAgentStatesAsync()).map((s) => s.id)).toEqual(['agent-pan-2']);
  });

  it('returns copies whose top-level fields can change without touching the cache', async () => {
    writeState('agent-pan-1', state('agent-pan-1'));
    const [first] = await listAgentStatesAsync();
    first!.status = 'mutated';
    const [second] = await listAgentStatesAsync();
    expect(second?.status).toBe('running');
  });
});

describe('one parse for both lists (PAN-7176)', () => {
  const agent = (over: Record<string, unknown> = {}) => ({ id: 'agent-pan-1', issueId: 'PAN-1', role: 'work', model: 'm', status: 'running', startedAt: 'x', workspace: '/w', ...over });

  it('does not read a file again that the synchronous list has parsed', async () => {
    writeState('agent-pan-1', agent());
    const first = listAgentStatesSync();
    expect(await listAgentStatesAsync()).toEqual(first);
    expect(first.map((state) => state.id)).toEqual(['agent-pan-1']);
    expect(fsReads.readFile).toBe(0);
  });

  it('returns the new content of a file that changed after the synchronous read', async () => {
    writeState('agent-pan-1', agent());
    listAgentStatesSync();
    writeState('agent-pan-1', agent({ model: 'another-model' }));
    expect((await listAgentStatesAsync())[0]?.model).toBe('another-model');
    expect(listAgentStatesSync()[0]?.model).toBe('another-model');
  });

  it('keeps its own object when a caller changes a returned state', async () => {
    writeState('agent-pan-1', agent());
    listAgentStatesSync()[0]!.model = 'changed by a caller';
    expect((await listAgentStatesAsync())[0]?.model).toBe('m');
    expect(listAgentStatesSync()[0]?.model).toBe('m');
  });
});
