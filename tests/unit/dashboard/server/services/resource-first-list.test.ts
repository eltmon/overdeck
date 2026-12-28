/** PAN-7251: the issue list and the scan state before a project's first scan. */
import { afterEach, describe, expect, it } from 'vitest';
import type { BackendPane } from '@overdeck/contracts';

import {
  buildFirstList,
  buildResourceScan,
  liveProjectsFirst,
  noteProjectScanEnded,
  noteProjectScanFailed,
  resetProjectScansForTests,
  type FirstListDeps,
} from '../../../../../src/dashboard/server/services/resource-first-list.js';
import { NOTHING_RESTS, setResting } from '../../../../../src/lib/projects/resting.js';

const pane = (agentId: string, overrides: Partial<BackendPane> = {}): BackendPane =>
  ({ id: `w1:${agentId}`, agentId, harness: 'claude-code', model: 'm', state: 'working', ...overrides }) as BackendPane;

const build = (overrides: Partial<Omit<FirstListDeps, 'signals'>> & { signals?: Partial<FirstListDeps['signals']> } = {}) => buildFirstList({
  panes: [],
  isAgentSession: (name) => /^(agent|planning|review|strike)-/.test(name),
  projectOf: (id) => id.startsWith('PAN-') ? { path: '/p/a', name: 'a' } : id.startsWith('KEY-') ? { path: '/p/b', name: 'b' } : null,
  ...overrides,
  signals: { trackerIssues: new Map(), tmuxSessions: [], remoteAgentStates: [], ...overrides.signals },
});

describe('buildFirstList', () => {
  it('has one row for each issue with a live agent, in its project', () => {
    const list = build({
      panes: [pane('agent-pan-1', { issue: 'PAN-1', role: 'work' }), pane('agent-pan-1-worker-1', { issue: 'PAN-1', role: 'worker', state: 'idle' })],
      signals: {
        tmuxSessions: ['strike-key-2', 'conv-20261224-aaaa'],
        trackerIssues: new Map([['PAN-1', { identifier: 'PAN-1', title: 'First', createdAt: '2026-04-07T07:00:00Z' }]]),
        remoteAgentStates: [{ issueId: 'pan-3', vmName: 'vm', status: 'running', model: 'm', startedAt: '2026-12-24T00:00:00.000Z' }],
      },
    });

    expect([...list.keys()].sort()).toEqual(['/p/a', '/p/b']);
    expect(list.get('/p/a')!.map((row) => [row.issueId, row.title, row.status, row.resourceDetails.tmuxSessionCount]))
      .toEqual([['PAN-1', 'First', 'running', 2], ['PAN-3', 'PAN-3', 'running', 0]]);
    expect(list.get('/p/a')!.map((row) => row.createdAt)).toEqual(['2026-04-07T07:00:00Z', undefined]);
    expect(list.get('/p/b')!.map((row) => [row.issueId, row.projectName, row.state])).toEqual([['KEY-2', 'b', null]]);
  });

  it('leaves out ended agents, operator conversations and issues of no registered project', () => {
    const list = build({
      panes: [pane('agent-pan-1', { issue: 'PAN-1', state: 'exited' }), pane('conv-20261224-bbbb', { issue: 'PAN-2', role: 'conversation' })],
      signals: { tmuxSessions: ['agent-pan-1', 'agent-other-9'] },
    });
    expect(list.size).toBe(0);
  });

  it('names the lane by the agents that run', () => {
    const label = (...panes: BackendPane[]) => build({ panes }).get('/p/a')![0]!.stateLabel;
    expect(label(pane('agent-pan-1', { issue: 'PAN-1', role: 'work' }))).toBe('In Progress');
    expect(label(pane('planning-pan-1', { issue: 'PAN-1', role: 'plan' }))).toBe('Planning');
    expect(label(pane('agent-pan-1', { issue: 'PAN-1', role: 'work' }), pane('agent-pan-1-review', { issue: 'PAN-1', role: 'review' }))).toBe('In Review');
  });
});

describe('buildResourceScan', () => {
  afterEach(() => { resetProjectScansForTests(); setResting(NOTHING_RESTS, 0); });
  const projects = [{ key: 'a', config: { path: '/p/a' } }, { key: 'b', config: { path: '/p/b' } }];

  it('is complete only when every project had a full scan', () => {
    const at = Date.parse('2026-12-24T00:00:00.000Z');
    const scan = () => buildResourceScan(projects, () => at);
    expect(scan()).toEqual({ complete: false, projects: { a: { state: 'waiting', scannedAt: null }, b: { state: 'waiting', scannedAt: null } } });
    noteProjectScanEnded('/p/a');
    expect(scan()).toMatchObject({ complete: false, projects: { a: { state: 'ready', scannedAt: '2026-12-24T00:00:00.000Z' }, b: { state: 'waiting' } } });
    noteProjectScanEnded('/p/b');
    expect(scan().complete).toBe(true);
  });

  it('says that a project without a scan rests, and leaves its state as it is (PAN-7684)', () => {
    setResting({ projects: ['a', 'b'], repositories: [], linear: false }, 24 * 60 * 60_000);
    noteProjectScanEnded('/p/b');
    // Asleep is the reason, also when the check plan would not read it soon either.
    const { projects: scans } = buildResourceScan(projects, () => 0, () => '2026-12-24T11:12:00.000Z', () => true);
    expect(scans.a).toEqual({ state: 'waiting', scannedAt: null, keptAt: '2026-12-24T11:12:00.000Z', asleep: true });
    expect(scans.b).not.toHaveProperty('asleep');
    setResting(NOTHING_RESTS, 0);
    expect(buildResourceScan(projects, () => 0).projects.a).not.toHaveProperty('asleep');
  });

  it('names a waiting project that is not read on purpose, and no other one (PAN-7681)', () => {
    const scan = () => buildResourceScan(projects, () => 1, undefined, (path) => path === '/p/a');
    expect(scan()).toEqual({ complete: false, projects: { a: { state: 'waiting', scannedAt: null, deferred: true }, b: { state: 'waiting', scannedAt: null } } });
    noteProjectScanFailed('/p/a');
    expect(scan().projects['a']).toEqual({ state: 'failed', scannedAt: null });
    noteProjectScanEnded('/p/a');
    expect(scan().projects['a']).not.toHaveProperty('deferred');
  });

  it('says that the first scan failed, and keeps a scanned project ready when a later one fails', () => {
    noteProjectScanFailed('/p/a');
    noteProjectScanEnded('/p/b');
    noteProjectScanFailed('/p/b');
    expect(buildResourceScan(projects, () => 1).projects).toMatchObject({ a: { state: 'failed', scannedAt: null }, b: { state: 'ready' } });
    noteProjectScanEnded('/p/a');
    expect(buildResourceScan(projects, () => 1).complete).toBe(true);
  });
});

it('liveProjectsFirst moves only the projects with live agents', () => {
  const list = ['1', '2', '3', '4'].map((path) => ({ path }));
  expect(liveProjectsFirst(list, new Set(['4', '2'])).map((project) => project.path)).toEqual(['2', '4', '1', '3']);
});
