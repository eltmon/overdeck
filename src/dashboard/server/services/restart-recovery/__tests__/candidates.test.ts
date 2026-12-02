/**
 * PAN-5803 WI-3: restart candidates selected by transcript activity time.
 * Session indexes are real files in a temp agents dir with set mtimes; rows,
 * agent states, stop marks and projects are injected.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  describeAgent,
  describeConversation,
  INDEX_TAIL_BYTES,
  readActivityTime,
  selectRestartCandidates,
  type CandidateAgentState,
  type CandidateConversationRow,
  type CandidateDeps,
} from '../candidates.js';

const MIN = 60_000;
const ENDED = Date.parse('2026-12-01T10:00:00.000Z');
const WINDOW_END = ENDED + 90_000;

let dir: string;
let agentsDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5803-candidates-'));
  agentsDir = join(dir, 'agents');
  mkdirSync(agentsDir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function setMtime(path: string, ms: number): void {
  utimesSync(path, ms / 1000, ms / 1000);
}

/** Write a session index whose mtime is `ms`; with a transcript, name it last. */
function writeIndex(session: string, ms: number, transcriptMs?: number): string {
  const sessionDir = join(agentsDir, session);
  mkdirSync(sessionDir, { recursive: true });
  const lines = [JSON.stringify({ sessionId: 's-1', at: new Date(ms).toISOString(), source: 'start', harness: 'claude-code', model: 'opus' })];
  if (transcriptMs !== undefined) {
    const transcript = join(sessionDir, 'transcript.jsonl');
    writeFileSync(transcript, '{}\n');
    setMtime(transcript, transcriptMs);
    lines.push(JSON.stringify({ sessionId: 's-2', at: new Date(ms).toISOString(), source: 'start', path: transcript }));
  }
  const indexPath = join(sessionDir, 'sessions.json');
  writeFileSync(indexPath, `${lines.join('\n')}\n`);
  setMtime(indexPath, ms);
  return sessionDir;
}

function conv(name: string, overrides: Partial<CandidateConversationRow> = {}): CandidateConversationRow {
  return {
    name,
    tmuxSession: `conv-${name}`,
    title: `Title ${name}`,
    status: 'active',
    endedAt: null,
    archivedAt: null,
    origin: 'local',
    releasedTo: null,
    cwd: `/projects/alpha/${name}`,
    projectKey: null,
    harness: 'claude-code',
    model: 'claude-opus-5-5',
    ...overrides,
  };
}

function agent(id: string, overrides: Partial<CandidateAgentState> = {}): CandidateAgentState {
  return {
    id,
    issueId: id.replace(/^agent-/, '').toUpperCase(),
    role: 'work',
    model: 'claude-opus-5-5',
    harness: 'claude-code',
    status: 'running',
    ...overrides,
  } as CandidateAgentState;
}

function deps(input: {
  rows?: CandidateConversationRow[];
  agents?: CandidateAgentState[];
  stopped?: Set<string>;
  held?: Set<string>;
  paused?: Set<string>;
} = {}): Partial<CandidateDeps> {
  const rows = input.rows ?? [];
  const agents = input.agents ?? [];
  return {
    agentsDir: () => agentsDir,
    listConversations: () => rows,
    getConversation: (name) => rows.find((row) => row.name === name) ?? null,
    listAgentStates: async () => agents,
    getAgentState: (id) => agents.find((a) => a.id === id) ?? null,
    stoppedSince: (name) => input.stopped?.has(name) ?? false,
    isHeld: (name) => input.held?.has(name) ?? false,
    isPaused: (session) => input.paused?.has(session) ?? false,
    projectKeyForCwd: async (cwd) => (cwd.startsWith('/projects/alpha') ? 'alpha' : null),
    projectName: (key) => (key === 'alpha' ? 'Alpha Project' : null),
    projectForIssue: (issueId) => (issueId.startsWith('PAN') ? { projectKey: 'overdeck', projectName: 'Overdeck' } : null),
  };
}

describe('readActivityTime', () => {
  it('returns the newer of the index and transcript mtimes', async () => {
    const sessionDir = writeIndex('conv-a', ENDED - 5 * MIN, ENDED - 2 * MIN);
    expect(await readActivityTime(sessionDir)).toBe(ENDED - 2 * MIN);
  });

  it('returns the index mtime when the last entry names no transcript', async () => {
    const sessionDir = writeIndex('conv-a', ENDED - 5 * MIN);
    expect(await readActivityTime(sessionDir)).toBe(ENDED - 5 * MIN);
  });

  it('returns null without an index and for a legacy JSON-array index', async () => {
    expect(await readActivityTime(join(agentsDir, 'conv-missing'))).toBeNull();
    const sessionDir = join(agentsDir, 'conv-legacy');
    mkdirSync(sessionDir);
    writeFileSync(join(sessionDir, 'sessions.json'), JSON.stringify(['id-1', 'id-2']));
    expect(await readActivityTime(sessionDir)).toBeNull();
  });

  it('reads an 8 MB index through its last 64 KiB only', async () => {
    const sessionDir = join(agentsDir, 'agent-big');
    mkdirSync(sessionDir);
    const line = `${JSON.stringify({ sessionId: 'x', at: '2026-12-01T09:00:00.000Z', source: 'heartbeat', padding: 'p'.repeat(200) })}\n`;
    const indexPath = join(sessionDir, 'sessions.json');
    writeFileSync(indexPath, line.repeat(Math.ceil((8 * 1024 * 1024) / line.length)));
    setMtime(indexPath, ENDED - MIN);
    const lengths: number[] = [];
    const { open } = await import('node:fs/promises');
    const readRange = async (path: string, position: number, length: number) => {
      lengths.push(length);
      const handle = await open(path, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    };
    expect(await readActivityTime(sessionDir, { readRange })).toBe(ENDED - MIN);
    expect(lengths).toHaveLength(1);
    expect(lengths[0]).toBeLessThanOrEqual(INDEX_TAIL_BYTES);
  });
});

describe('readActivityTime short-circuit', () => {
  it('answers an index written after notAfterMs without reading it', async () => {
    const sessionDir = writeIndex('conv-late', ENDED + 10 * MIN);
    const readRange = vi.fn(async () => '');
    expect(await readActivityTime(sessionDir, { readRange }, { notAfterMs: ENDED })).toBe(ENDED + 10 * MIN);
    expect(readRange).not.toHaveBeenCalled();
  });
});

describe('selectRestartCandidates', () => {
  const run = (d: Partial<CandidateDeps>, kinds: Array<'conversation' | 'agent'> = ['conversation', 'agent']) =>
    selectRestartCandidates({ endedAtMs: ENDED, windowEndMs: WINDOW_END, kinds }, d);

  it('selects an in-window conversation with its details', async () => {
    writeIndex('conv-a', ENDED - 5 * MIN);
    const found = await run(deps({ rows: [conv('a', { status: 'ended', endedAt: new Date(ENDED + MIN).toISOString() })] }));
    expect(found.conversations).toEqual([{
      name: 'a',
      title: 'Title a',
      session: 'conv-a',
      projectKey: 'alpha',
      projectName: 'Alpha Project',
      harness: 'claude-code',
      model: 'claude-opus-5-5',
      lastActivityAt: new Date(ENDED - 5 * MIN).toISOString(),
    }]);
    expect(found.notListed).toEqual([]);
  });

  it('excludes a conversation active 15 min before the end, but includes conv-flywheel at 20 min', async () => {
    writeIndex('conv-old', ENDED - 15 * MIN);
    writeIndex('conv-flywheel', ENDED - 20 * MIN);
    const rows = [conv('old'), conv('flywheel', { tmuxSession: 'conv-flywheel', projectKey: 'overdeck' })];
    const found = await run(deps({ rows }));
    expect(found.conversations.map((c) => c.name)).toEqual(['flywheel']);
    expect(found.notListed).toEqual([]);
  });

  it('excludes a session whose only activity is after the window end, and does not list it', async () => {
    writeIndex('conv-late', WINDOW_END + 2 * MIN);
    writeIndex('agent-pan-9', WINDOW_END + 2 * MIN);
    const found = await run(deps({ rows: [conv('late')], agents: [agent('agent-pan-9')], paused: new Set(['conv-late']) }));
    expect(found).toEqual({ conversations: [], agents: [], notListed: [] });
  });

  it('lists in-window paused, held, stopped-on-purpose and ended-before sessions with their reasons', async () => {
    for (const name of ['paused', 'held', 'stopped', 'ended']) writeIndex(`conv-${name}`, ENDED - 3 * MIN);
    writeIndex('agent-pan-1', ENDED - 3 * MIN);
    writeIndex('agent-pan-2', ENDED - 3 * MIN);
    writeIndex('agent-pan-3', ENDED - 3 * MIN);
    const found = await run(deps({
      rows: [
        conv('paused'),
        conv('held'),
        conv('stopped'),
        conv('ended', { status: 'ended', endedAt: new Date(ENDED - 5 * MIN).toISOString() }),
      ],
      agents: [
        agent('agent-pan-1', { paused: true }),
        agent('agent-pan-2', { stoppedByUser: true, status: 'stopped', stoppedAt: new Date(ENDED - 2 * MIN).toISOString() }),
        agent('agent-pan-3', { status: 'stopped', stoppedAt: new Date(ENDED - 5 * MIN).toISOString() }),
      ],
      paused: new Set(['conv-paused']),
      held: new Set(['held']),
      stopped: new Set(['stopped']),
    }));
    expect(found.conversations).toEqual([]);
    expect(found.agents).toEqual([]);
    const reasons = Object.fromEntries(found.notListed.map((n) => [n.id, n.reason]));
    expect(reasons).toEqual({
      paused: 'paused',
      held: 'held',
      stopped: 'stopped on purpose',
      ended: 'ended before the restart',
      'agent-pan-1': 'paused',
      'agent-pan-2': 'stopped on purpose',
      'agent-pan-3': 'ended before the restart',
    });
  });

  it('never scans archived, vault or released conversations', async () => {
    for (const name of ['arch', 'vault', 'released']) writeIndex(`conv-${name}`, ENDED - MIN);
    const found = await run(deps({
      rows: [conv('arch', { archivedAt: '2026-11-01T00:00:00Z' }), conv('vault', { origin: 'vault' }), conv('released', { releasedTo: 'laptop' })],
      paused: new Set(['conv-arch', 'conv-vault', 'conv-released']),
    }));
    expect(found).toEqual({ conversations: [], agents: [], notListed: [] });
  });

  it('selects in-window work agents with details and ignores review and planning agents', async () => {
    writeIndex('agent-pan-5', ENDED - 2 * MIN);
    writeIndex('agent-pan-6', ENDED - 2 * MIN);
    writeIndex('planning-pan-7', ENDED - 2 * MIN);
    const found = await run(deps({
      agents: [
        agent('agent-pan-5'),
        agent('agent-pan-6', { role: 'review' } as Partial<CandidateAgentState>),
        agent('planning-pan-7', { role: 'planning' } as Partial<CandidateAgentState>),
      ],
    }), ['agent']);
    expect(found.agents).toEqual([{
      id: 'agent-pan-5',
      issueId: 'PAN-5',
      label: 'PAN-5 work agent',
      role: 'work',
      session: 'agent-pan-5',
      projectKey: 'overdeck',
      projectName: 'Overdeck',
      harness: 'claude-code',
      model: 'claude-opus-5-5',
      lastActivityAt: new Date(ENDED - 2 * MIN).toISOString(),
    }]);
    expect(found.notListed).toEqual([]);
  });

  it('scans only the requested kinds', async () => {
    writeIndex('conv-a', ENDED - MIN);
    writeIndex('agent-pan-5', ENDED - MIN);
    const found = await run(deps({ rows: [conv('a')], agents: [agent('agent-pan-5')] }), ['agent']);
    expect(found.conversations).toEqual([]);
    expect(found.agents.map((a) => a.id)).toEqual(['agent-pan-5']);
  });
});

describe('describe helpers', () => {
  it('describeConversation prefers the row projectKey and falls back to the key as name', async () => {
    writeIndex('conv-b', ENDED - MIN);
    const details = await describeConversation('b', deps({ rows: [conv('b', { projectKey: 'zeta', cwd: '/elsewhere' })] }));
    expect(details).toMatchObject({ session: 'conv-b', projectKey: 'zeta', projectName: 'zeta', lastActivityAt: new Date(ENDED - MIN).toISOString() });
    expect(await describeConversation('missing', deps())).toEqual({});
  });

  it('describeAgent resolves the project from the issue', async () => {
    const details = await describeAgent('agent-pan-8', deps({ agents: [agent('agent-pan-8')] }));
    expect(details).toMatchObject({ session: 'agent-pan-8', projectKey: 'overdeck', projectName: 'Overdeck', role: 'work', lastActivityAt: null });
  });
});
