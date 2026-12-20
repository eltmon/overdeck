import { describe, expect, it } from 'vitest';

import type { ProcStat } from '../../../cloister/runaway-process-patrol.js';
import {
  attributeProcess,
  parseEnviron,
  parseLsofCwd,
  PARENT_WALK_LIMIT,
  type AttributionDeps,
  type AttributionInputs,
} from '../attribution.js';
import { stoppedConfiguredPorts } from '../configured-ports.js';

const INPUTS: AttributionInputs = {
  projectRoots: ['/home/op/Projects/app'],
  conversations: [
    { name: 'foo', cwd: '/home/op/Projects/app', issueId: 'pan-7' },
    { name: 'docs', cwd: '/home/op/Projects/app/docs', issueId: null },
    { name: 'bar', cwd: '/home/op/Projects/other', issueId: null },
  ],
  agentIssue: (agentId) => (agentId === 'agent-pan-9' ? 'PAN-9' : null),
};

interface FakeProcess {
  readonly env?: Record<string, string>;
  readonly comm?: string;
  readonly ppid?: number;
  readonly cwd?: string;
}

const stat = (comm: string, ppid: number): ProcStat => ({
  comm,
  ppid,
  pgid: 0,
  cpuTicks: 0,
  nice: 0,
  starttime: 0,
  rssPages: 0,
});

const procDeps = (processes: Record<number, FakeProcess>): AttributionDeps => ({
  platform: 'linux',
  readEnviron: async (pid) => processes[pid]?.env ?? null,
  readStat: async (pid) => {
    const process = processes[pid];
    return process === undefined ? null : stat(process.comm ?? 'node', process.ppid ?? 1);
  },
  readCwd: async (pid) => processes[pid]?.cwd ?? null,
});

describe('attributeProcess', () => {
  it('attributes OVERDECK_CONVERSATION=foo to conversation foo and its issue', async () => {
    const owners = await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env: { OVERDECK_CONVERSATION: 'foo' } } }));
    expect(owners).toEqual([
      { kind: 'conversation', name: 'foo' },
      { kind: 'issue', issueId: 'PAN-7' },
    ]);
  });

  it('falls through an unknown conversation name to the agent and issue variables', async () => {
    const env = { OVERDECK_CONVERSATION: 'agent-pan-9', OVERDECK_AGENT_ID: 'agent-pan-9', OVERDECK_ISSUE_ID: 'PAN-9' };
    expect(await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env } }))).toEqual([{ kind: 'issue', issueId: 'PAN-9' }]);
    expect(await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env: { OVERDECK_CONVERSATION: 'conv-gone' } } }))).toEqual([
      { kind: 'conversation', name: 'gone' },
    ]);
  });

  it('reads the conversation name out of its conv-<name> terminal session', async () => {
    const owners = await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env: { OVERDECK_CONVERSATION: 'conv-bar' } } }));
    expect(owners).toEqual([{ kind: 'conversation', name: 'bar' }]);
  });

  it('keeps the prefix of a conversation stored with it, conv-flywheel (PAN-6885)', async () => {
    const inputs = { ...INPUTS, conversations: [...INPUTS.conversations, { name: 'conv-flywheel', cwd: '/home/op/Projects/app', issueId: null }] };
    const owners = await attributeProcess(100, 'node', inputs, procDeps({ 100: { env: { OVERDECK_CONVERSATION: 'conv-flywheel' } } }));
    expect(owners).toEqual([{ kind: 'conversation', name: 'conv-flywheel' }]);
  });

  it('attributes OVERDECK_AGENT_ID with an agent state to that agent issue, then OVERDECK_ISSUE_ID', async () => {
    expect(
      await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env: { OVERDECK_AGENT_ID: 'agent-pan-9' } } })),
    ).toEqual([{ kind: 'issue', issueId: 'PAN-9' }]);
    expect(
      await attributeProcess(
        100,
        'node',
        INPUTS,
        procDeps({ 100: { env: { OVERDECK_AGENT_ID: 'agent-gone', OVERDECK_ISSUE_ID: 'pan-11' } } }),
      ),
    ).toEqual([{ kind: 'issue', issueId: 'PAN-11' }]);
  });

  it('attributes a child without Overdeck env through its parent env', async () => {
    const owners = await attributeProcess(
      300,
      'vite',
      INPUTS,
      procDeps({
        300: { env: { PATH: '/usr/bin' }, ppid: 200, cwd: '/tmp/elsewhere' },
        200: { env: { PATH: '/usr/bin' }, ppid: 100 },
        100: { env: { OVERDECK_CONVERSATION: 'foo' }, ppid: 1 },
      }),
    );
    expect(owners).toEqual([
      { kind: 'conversation', name: 'foo' },
      { kind: 'issue', issueId: 'PAN-7' },
    ]);
  });

  it(`stops the parent walk after ${PARENT_WALK_LIMIT} parents`, async () => {
    const processes: Record<number, FakeProcess> = {};
    for (let pid = 10; pid < 10 + PARENT_WALK_LIMIT + 1; pid += 1) processes[pid] = { env: {}, ppid: pid + 1 };
    processes[10 + PARENT_WALK_LIMIT + 1] = { env: { OVERDECK_ISSUE_ID: 'PAN-1' }, ppid: 1 };
    expect(await attributeProcess(10, 'node', INPUTS, procDeps(processes))).toBeNull();
  });

  it('attributes a cwd under workspaces/feature-pan-12/ to PAN-12', async () => {
    const owners = await attributeProcess(
      100,
      'node',
      INPUTS,
      procDeps({ 100: { env: {}, cwd: '/home/op/Projects/app/workspaces/feature-pan-12/frontend' } }),
    );
    expect(owners).toEqual([{ kind: 'issue', issueId: 'PAN-12' }]);
  });

  it('attributes a cwd to the conversation with the longest matching cwd', async () => {
    const owners = await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env: {}, cwd: '/home/op/Projects/app/docs/site' } }));
    expect(owners).toEqual([{ kind: 'conversation', name: 'docs' }]);
  });

  it('drops docker-proxy, unreadable and unattributed processes', async () => {
    const env = { OVERDECK_ISSUE_ID: 'PAN-1' };
    expect(await attributeProcess(100, 'docker-proxy', INPUTS, procDeps({ 100: { env } }))).toBeNull();
    expect(await attributeProcess(100, null, INPUTS, procDeps({ 100: { env, comm: 'docker-proxy' } }))).toBeNull();
    expect(await attributeProcess(100, 'node', INPUTS, procDeps({}))).toBeNull();
    expect(await attributeProcess(100, 'node', INPUTS, procDeps({ 100: { env: {}, cwd: '/srv/unrelated' } }))).toBeNull();
  });

  it('reads only the cwd on macOS and nothing on Windows', async () => {
    const cwd = '/home/op/Projects/app/workspaces/feature-pan-3';
    expect(await attributeProcess(100, 'node', INPUTS, { platform: 'darwin', readCwd: async () => cwd })).toEqual([
      { kind: 'issue', issueId: 'PAN-3' },
    ]);
    expect(await attributeProcess(100, 'node', INPUTS, { platform: 'win32' })).toBeNull();
  });
});

describe('attribution parsers', () => {
  it('parses a NUL-separated environ', () => {
    expect(parseEnviron('A=1\0OVERDECK_CONVERSATION=conv-foo\0BROKEN\0')).toEqual({
      A: '1',
      OVERDECK_CONVERSATION: 'conv-foo',
    });
  });

  it('parses the cwd out of lsof -Fn output', () => {
    expect(parseLsofCwd('p123\nfcwd\nn/Users/op/app\n')).toBe('/Users/op/app');
    expect(parseLsofCwd('')).toBeNull();
  });
});

describe('stoppedConfiguredPorts', () => {
  it('yields a stopped configured row for a configured port with no listener', () => {
    const ports = [
      { port: 3000, label: 'frontend' },
      { port: 8080, label: 'api' },
    ];
    expect(stoppedConfiguredPorts(ports, new Set([3000]))).toEqual([
      { port: 8080, label: 'api', status: 'stopped', source: 'configured' },
    ]);
  });
});
