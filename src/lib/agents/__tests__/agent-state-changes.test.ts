/** PAN-7379: the notes about written agent state files. */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_STATE_CHANGES_MAX_BYTES, agentStateChangesFile, createAgentStateChangeReader, noteAgentStateChange, replaceLargeAgentStateChanges } from '../agent-state-changes.js';
import { saveAgentState, saveAgentStateSync, type AgentState } from '../agent-state.js';
import { removeAgentStateDir } from '../state-dir-removal.js';
import { loadRemoteAgentState, saveRemoteAgentState } from '../../remote/remote-agents.js';

vi.mock('../../registry/feature-registry-population.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordFeatureRegistryLifecycle: vi.fn(async () => undefined),
}));

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'agent-changes-'));
  process.env.OVERDECK_HOME = home;
  mkdirSync(join(home, 'agents'));
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const state = (id: string) => ({ id, issueId: 'PAN-1', role: 'work', model: 'm', status: 'running', startedAt: '2026-12-24T10:00:00.000Z', workspace: '/w' }) as unknown as AgentState;
const remote = (id: string) => ({ id, issueId: 'PAN-1', location: 'remote', status: 'running', vmName: 'vm' }) as never;
/** A reader whose first, always complete, answer is already given. */
const reader = () => {
  const read = createAgentStateChangeReader();
  expect(read()).toBe('all');
  return read;
};

describe('a note after every write', () => {
  it.each([
    ['saveAgentStateSync', () => saveAgentStateSync(state('agent-pan-1'))],
    ['saveAgentState', () => Effect.runPromise(saveAgentState(state('agent-pan-1')))],
    ['saveRemoteAgentState', () => saveRemoteAgentState(remote('agent-pan-1'))],
    ['removeAgentStateDir', async () => {
      const dir = join(home, 'agents', 'agent-pan-1');
      mkdirSync(dir);
      writeFileSync(join(dir, 'transcript.jsonl'), '{}');
      writeFileSync(join(dir, 'state.json'), '{}');
      await removeAgentStateDir(dir, join(home, 'agents'));
      expect(existsSync(dir)).toBe(true);
    }],
  ])('%s', async (_name, write) => {
    const read = reader();
    await write();
    expect([...read()]).toEqual(['agent-pan-1']);
    expect([...read()]).toEqual([]);
  });

  it('saves the state also when the note cannot be written', () => {
    mkdirSync(agentStateChangesFile());
    saveAgentStateSync(state('agent-pan-1'));
    expect(JSON.parse(readFileSync(join(home, 'agents', 'agent-pan-1', 'state.json'), 'utf8'))).toMatchObject({ id: 'agent-pan-1' });
  });

  it('puts a remote state and its note into the home in use', () => {
    const other = join(home, 'other');
    process.env.OVERDECK_HOME = other;
    const read = reader();
    saveRemoteAgentState(remote('agent-pan-9'));
    expect(existsSync(join(other, 'agents', 'agent-pan-9', 'remote-state.json'))).toBe(true);
    expect([...read()]).toEqual(['agent-pan-9']);
    process.env.OVERDECK_HOME = home;
    expect(loadRemoteAgentState('agent-pan-9')).toBeNull();
  });
});

describe('the reader', () => {
  it('reads a half-written line once, when it is complete', () => {
    const read = reader();
    appendFileSync(agentStateChangesFile(), 'agent-pan-1\nagent-p');
    expect([...read()]).toEqual(['agent-pan-1']);
    expect([...read()]).toEqual([]);
    appendFileSync(agentStateChangesFile(), 'an-2\n');
    expect([...read()]).toEqual(['agent-pan-2']);
  });

  it('takes no name that leaves the agents folder', () => {
    const read = reader();
    appendFileSync(agentStateChangesFile(), '../x\n..\n\nagent-pan-1\n');
    expect([...read()]).toEqual(['agent-pan-1']);
  });

  it('asks for everything after a replacement, also when the new notes exceed its position', () => {
    appendFileSync(agentStateChangesFile(), 'x'.repeat(AGENT_STATE_CHANGES_MAX_BYTES) + '\n');
    const read = reader();
    const position = statSync(agentStateChangesFile()).size;
    replaceLargeAgentStateChanges();
    expect(statSync(agentStateChangesFile()).size).toBe(0);
    appendFileSync(agentStateChangesFile(), 'agent-pan-1\n'.repeat(position / 10));
    expect(statSync(agentStateChangesFile()).size).toBeGreaterThan(position);
    expect(read()).toBe('all');
  });

  it('asks for everything when the file is smaller or gone, and leaves a small file alone', () => {
    noteAgentStateChange('agent-pan-1');
    noteAgentStateChange('agent-pan-2');
    const read = reader();
    replaceLargeAgentStateChanges();
    expect([...read()]).toEqual([]);
    writeFileSync(agentStateChangesFile(), 'a\n');
    expect(read()).toBe('all');
    rmSync(agentStateChangesFile());
    expect(read()).toBe('all');
  });
});
