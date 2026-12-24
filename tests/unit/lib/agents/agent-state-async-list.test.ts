/**
 * PAN-3920 review: the Agents Directory scans agent states asynchronously,
 * skips conversation dirs before reading, and tolerates a state.json that
 * vanished between readdir and read (agent GC) instead of failing the build.
 *
 * PAN-6440: parsed states are cached by (mtimeMs, size), the directory is re-listed when its mtime
 * changes, and callers get copies they can change at the top level.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsReads = vi.hoisted(() => ({ readFile: 0, stat: [] as string[], afterRead: null as (() => void) | null }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      fsReads.readFile += 1;
      return actual.readFile(...args).then((content) => {
        const hook = fsReads.afterRead;
        fsReads.afterRead = null;
        hook?.();
        return content;
      });
    }) as typeof actual.readFile,
    stat: ((...args: Parameters<typeof actual.stat>) => {
      fsReads.stat.push(String(args[0]));
      return actual.stat(...args);
    }) as typeof actual.stat,
  };
});

import { agentStateChangesFile, noteAgentStateChange } from '../../../../src/lib/agents/agent-state-changes.js';
import { removeAgentStateDir } from '../../../../src/lib/agents/state-dir-removal.js';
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

describe('asks only about what changed (PAN-7379)', () => {
  const agent = (id: string, status = 'stopped', over: Record<string, unknown> = {}) => ({ id, issueId: 'PAN-1', role: 'work', model: 'm', status, startedAt: 'x', workspace: '/w', ...over });
  /** What a writer in any process does. */
  const write = (id: string, status: string, over: Record<string, unknown> = {}) => {
    writeState(id, agent(id, status, over));
    noteAgentStateChange(id);
  };
  const facts = (states: ReadonlyArray<{ id: string; status: string; model: string }>) => states.map(({ id, status, model }) => `${id} ${status} ${model}`).sort();
  /** The files as they are now, read without the module under test. */
  const truth = () => facts(readdirSync(join(home, 'agents')).flatMap((id) => {
    try { return [JSON.parse(readFileSync(join(home, 'agents', id, 'state.json'), 'utf8'))]; } catch { return []; }
  }));
  const statesAsked = () => fsReads.stat.filter((path) => path.endsWith('state.json')).length;

  it.each([['asynchronous', async () => listAgentStatesAsync()], ['synchronous', async () => listAgentStatesSync()]])('gives the answer of a full read after every change (%s)', async (_name, list) => {
    for (let n = 0; n < 20; n += 1) writeState(`agent-pan-${n}`, agent(`agent-pan-${n}`));
    expect(facts(await list())).toEqual(truth());
    const steps: Array<() => void | Promise<unknown>> = [
      () => write('agent-pan-3', 'running'),
      () => write('agent-pan-3', 'stopped'),
      // The same length and possibly the same time: only the note tells.
      () => write('agent-pan-3', 'stopped', { model: 'x' }),
      () => write('agent-pan-3', 'running', { model: 'y' }),
      () => writeState('agent-pan-3', agent('agent-pan-3', 'running', { model: 'an older program leaves no note' })),
      () => write('agent-pan-new', 'starting'),
      () => rmSync(join(home, 'agents', 'agent-pan-4'), { recursive: true }),
      () => { mkdirSync(join(home, 'agents', 'agent-pan-old')); },
      () => write('agent-pan-old', 'stopped'),
    ];
    for (const [index, step] of steps.entries()) {
      await step();
      expect(facts(await list()), `step ${index}`).toEqual(truth());
    }
  });

  it('drops a removed agent whose folder keeps a transcript', async () => {
    writeState('agent-pan-1', agent('agent-pan-1'));
    writeState('agent-pan-2', agent('agent-pan-2'));
    writeFileSync(join(home, 'agents', 'agent-pan-1', 'transcript.jsonl'), '{}');
    expect(await listAgentStatesAsync()).toHaveLength(2);
    await removeAgentStateDir(join(home, 'agents', 'agent-pan-1'), join(home, 'agents'));
    expect(readdirSync(join(home, 'agents'))).toContain('agent-pan-1');
    expect((await listAgentStatesAsync()).map((state) => state.id)).toEqual(['agent-pan-2']);
  });

  it('asks about no ended agent when nothing changed, and about the living and noted ones otherwise', async () => {
    for (let n = 0; n < 200; n += 1) writeState(`agent-pan-${n}`, agent(`agent-pan-${n}`));
    await listAgentStatesAsync();
    fsReads.stat.length = 0;
    expect(await listAgentStatesAsync()).toHaveLength(200);
    expect(statesAsked()).toBe(0);
    write('agent-pan-7', 'running');
    await listAgentStatesAsync();
    expect(statesAsked()).toBe(1);
    await listAgentStatesAsync();
    expect(statesAsked()).toBe(2);
  });

  it('loses no note when two lists run at the same time', async () => {
    for (let n = 0; n < 40; n += 1) writeState(`agent-pan-${n}`, agent(`agent-pan-${n}`));
    await listAgentStatesAsync();
    for (let round = 0; round < 20; round += 1) {
      write('agent-pan-5', 'stopped', { model: `a${round}` });
      const first = listAgentStatesAsync();
      write('agent-pan-5', 'stopped', { model: `b${round}` });
      await Promise.all([first, listAgentStatesAsync()]);
      expect(facts(await listAgentStatesAsync()), `round ${round}`).toEqual(truth());
    }
  });

  it.each([['asynchronous', async () => listAgentStatesAsync()], ['synchronous', async () => listAgentStatesSync()]])('reads a noted file also when its time and size are the same (%s)', async (_name, list) => {
    const file = join(home, 'agents', 'agent-pan-1', 'state.json');
    writeState('agent-pan-1', agent('agent-pan-1', 'stopped', { model: 'a' }));
    utimesSync(file, 1_790_000_000, 1_790_000_000);
    expect((await list())[0]?.model).toBe('a');
    const { size, mtimeMs } = statSync(file);
    write('agent-pan-1', 'stopped', { model: 'b' });
    utimesSync(file, 1_790_000_000, 1_790_000_000);
    expect(statSync(file)).toMatchObject({ size, mtimeMs });
    expect((await list())[0]?.model).toBe('b');
  });

  it.each([
    ['another note comes', () => undefined],
    // A new inode: the notes of the time between are unknown.
    ['the notes are replaced', () => { writeFileSync(`${agentStateChangesFile()}.new`, ''); renameSync(`${agentStateChangesFile()}.new`, agentStateChangesFile()); }],
  ])('reads a file once more when, just after it was read, it is written and %s', async (_name, then) => {
    writeState('agent-pan-1', agent('agent-pan-1', 'stopped', { model: 'a' }));
    await listAgentStatesAsync();
    write('agent-pan-1', 'stopped', { model: 'b' });
    let second: ReturnType<typeof listAgentStatesAsync> | undefined;
    fsReads.afterRead = () => {
      write('agent-pan-1', 'stopped', { model: 'c' });
      then();
      second = listAgentStatesAsync();
    };
    expect((await listAgentStatesAsync())[0]?.model).toMatch(/^[bc]$/);
    expect((await second!)[0]?.model).toBe('c');
    expect((await listAgentStatesAsync())[0]?.model).toBe('c');
  });

  it('reads an ended agent that an earlier list has skipped', async () => {
    writeState('conv-1', agent('conv-1'));
    writeState('agent-pan-1', agent('agent-pan-1'));
    expect((await listAgentStatesAsync({ skip: (name) => name.startsWith('conv-') })).map((state) => state.id)).toEqual(['agent-pan-1']);
    expect((await listAgentStatesAsync()).map((state) => state.id).sort()).toEqual(['agent-pan-1', 'conv-1']);
  });

  it('answers for the home in use', async () => {
    const first = home;
    writeState('agent-pan-1', agent('agent-pan-1', 'stopped', { model: 'first' }));
    expect((await listAgentStatesAsync())[0]?.model).toBe('first');
    home = mkdtempSync(join(tmpdir(), 'agent-state-other-'));
    process.env.OVERDECK_HOME = home;
    writeState('agent-pan-1', agent('agent-pan-1', 'stopped', { model: 'other' }));
    expect((await listAgentStatesAsync())[0]?.model).toBe('other');
    rmSync(home, { recursive: true });
    home = first;
    process.env.OVERDECK_HOME = home;
    expect((await listAgentStatesAsync())[0]?.model).toBe('first');
  });
});
