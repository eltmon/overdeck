/** PAN-8214 WI-3: a run in the log, in a conversation and on its page, a preview, and who decides, against a server that answers like the real one. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DelegationLogRecord, PlaybookEntry, PlaybookPreview, PlaybookRun, PlaybookRunStep } from '@overdeck/contracts';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { DialogProvider } from '../../../DialogProvider';
import { ViewLog } from '../log-view';
import { TracePlaybooks } from '../playbooks-trace';
import { PlaybooksView } from '../playbooks-view';

const at = (minute: number) => new Date(Date.now() - (30 - minute) * 60_000).toISOString();
const NAMES = ['design', 'build', 'check'];
const step = (id: string, more: Partial<PlaybookRunStep> = {}): PlaybookRunStep => ({ id, state: 'pending', attempt: 1, agent: null, workerId: null, delegationId: null, evidence: {}, startedAt: null, endedAt: null, ...more });
const accepted = (id: string, run: string, evidence: PlaybookRunStep['evidence']) =>
  step(id, { state: 'accepted', agent: { id, name: `the ${id} agent` }, workerId: `worker-${id}`, delegationId: `${run}-${id}`, evidence });
const runOf = (id: string, revision: number, more: Partial<PlaybookRun> = {}): PlaybookRun => ({
  id, revision: 1, playbook: { id: 'mobile-feature', title: 'Build a screen', revision, from: 'the operator' }, issueId: 'PAN-1', projectKey: 'app', requestedBy: 'conv-1', state: 'done',
  steps: [accepted('design', id, { screens: 'https://design.example/screens' }), accepted('build', id, { pull_request: 'https://git.example/pull/7' }), accepted('check', id, { verdict: 'pass' })],
  question: null, decisions: [], stop: null, triesLeft: 0, result: { title: 'A tested screen', evidence: [{ name: 'check.verdict', value: 'pass', workerId: null }], unresolved: [] }, startedAt: at(0), endedAt: at(20), ...more,
});
const job = (run: string, revision: number, name: string, minute: number): DelegationLogRecord => ({
  id: `${run}-${name}`, revision: 1, direction: 'sent', route: 'local', parentId: 'conv-1', caller: { kind: 'conversation', id: 'conv-1', label: 'conversation' }, callerModel: null, projectKey: 'app', issueId: 'PAN-1',
  target: { kind: 'local', id: name, label: `the ${name} agent` }, targetModel: null, capabilities: [name], selection: { kind: 'matched', rule: 'capability-match', ruleVersion: 1, override: null, candidates: [], routeRef: null },
  playbook: { id: 'mobile-feature', revision, run, step: name }, workerId: `worker-${name}`, summary: `Brief of ${name}.`, hasText: false, state: 'ended', queue: null, outcome: 'completed', reason: null, decisions: [], attempts: 1,
  requestedAt: at(minute), startedAt: at(minute), endedAt: at(minute + 1), durationMs: 60_000, usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null },
});
const waiting = (kind: 'start' | 'go-on' = 'start') => runOf('run-1', 1, {
  state: 'waiting', endedAt: null, steps: [accepted('design', 'run-1', {}), accepted('build', 'run-1', {}), step('check', { state: 'asking' })], question: { step: 'check', kind, text: 'May check start?', digest: 'digest-1' },
});
const ENTRY: PlaybookEntry = {
  id: 'mobile-feature', title: 'Build a screen', match: [], revision: 2, from: 'the operator', steps: NAMES.map((id) => ({ id, requires: [id], approval: false })),
  inputs: [{ name: 'ticket', type: 'link', options: [], optional: false, about: null }, { name: 'phones', type: 'number', options: [], optional: false, about: null }, { name: 'note', type: 'text', options: [], optional: true, about: null }],
};
const preview = (isSaved: boolean): PlaybookPreview => ({
  playbook: { id: 'mobile-feature', title: 'Build a screen', revision: isSaved ? 2 : null, from: 'the operator' }, ready: false, inputs: [],
  steps: NAMES.map((id) => ({ id, task: `Task of ${id}.`, requires: [id], uses: [], approval: false, agent: id === 'check' ? null : { id, name: `the ${id} agent` }, reason: id === 'check' ? 'Nobody.' : `has ${id}`, missing: id === 'check' ? ['check'] : [] })),
  problems: [{ severity: 'error', code: 'unknown-capability', message: 'No agent has the tag "check".', file: null, line: 3, column: 5, step: 'check', tag: 'check', playbook: 'mobile-feature' } as never],
});

let runs: PlaybookRun[];
let records: DelegationLogRecord[];
let mayDecide: boolean;
let refuseRuns: number | 'offline' | null;
let posts: Array<[string, Record<string, unknown>]>;
let onDecide: (approve: boolean) => Response;

beforeEach(() => {
  window.history.replaceState(null, '', '/agents');
  [runs, records, mayDecide, refuseRuns, posts] = [[], [], true, null, []];
  onDecide = (approve) => {
    runs = [approve ? runOf('run-1', 1) : runOf('run-1', 1, { state: 'stopped', stop: { step: 'check', code: 'not-approved', reason: 'The operator did not allow check.', unmet: [] } })];
    return Response.json({ run: runs[0] });
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, 'http://localhost');
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (pathname.endsWith('/preview')) return Response.json(preview('playbook' in body));
      posts.push([pathname, body]);
      if (pathname.endsWith('/decide')) return onDecide(body['approve'] as boolean);
      if (pathname === '/api/playbooks/runs') {
        runs = [runOf('run-1', 2, { state: 'running', endedAt: null, steps: [step('design', { state: 'working' }), step('build'), step('check')] })];
        return Response.json({ run: runs[0], isNew: true, message: 'Started.' });
      }
      runs = [runOf('run-1', 1, { state: 'canceled' })];
      return Response.json({ run: runs[0] });
    }
    if (pathname === '/api/playbooks/runs') {
      if (refuseRuns === 'offline') throw new TypeError('Failed to fetch');
      return refuseRuns === null ? Response.json({ runs, mayDecide }) : Response.json({ error: 'https://design.example/screens' }, { status: refuseRuns });
    }
    if (pathname === '/api/playbooks') return Response.json({ playbooks: [ENTRY], problems: [], projects: [], mayDecide });
    if (pathname.endsWith('/log/summary')) return Response.json({ truncated: false, overall: { total: 0 }, pairs: [], capabilities: [], callers: [], projects: [] });
    if (pathname.endsWith('/log')) return Response.json({ records, nextCursor: null });
    return Response.json({ record: records[0], text: null });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toast.success.mockReset();
});

const show = (children: ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider>{children}</DialogProvider></QueryClientProvider>);
const chat = (callerId = 'conv-1') => show(<TracePlaybooks callerId={callerId} issueId="PAN-1" live />);
const click = (name: string | RegExp, role = 'button') => act(async () => { fireEvent.click(screen.getByRole(role, { name })); });
const paths = () => vi.mocked(fetch).mock.calls.map(([input]) => String(input));

describe('trace.ac1: the log groups the jobs of a run', () => {
  const groups = () => [...document.querySelectorAll<HTMLElement>('[data-component="delegation-run"]')];
  const stepsOf = (group: HTMLElement) => [...group.querySelectorAll('[data-component="delegation-step"]')].map((one) => one.firstElementChild!.textContent);
  /** Newest first, as the server sends them. Another delegation and another run stand in between. */
  const mixed = () => [
    job('run-2', 2, 'build', 9), job('run-1', 1, 'check', 8), { ...job('x', 1, 'alone', 7), playbook: null }, job('run-2', 2, 'design', 6), job('run-1', 1, 'build', 5), job('run-1', 1, 'design', 2),
  ];

  it('shows the three jobs of one run in the order of its steps, with the evidence, and keeps two versions apart', async () => {
    records = mixed();
    runs = [runOf('run-2', 2, { state: 'running', endedAt: null, steps: [accepted('design', 'run-2', { screens: 'https://design.example/new' }), step('build', { state: 'working', delegationId: 'run-2-build' }), step('check')] }), runOf('run-1', 1)];
    show(<ViewLog />);
    await waitFor(() => expect(groups()).toHaveLength(2));
    const [second, first] = groups() as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent('Build a screen playbook mobile-feature, version 1');
    expect(second).toHaveTextContent('Build a screen playbook mobile-feature, version 2');
    expect(stepsOf(first)).toEqual(['1. design', '2. build', '3. check']);
    expect(stepsOf(second)).toEqual(['1. design', '2. build', '3. check has not started']);
    expect([...first.querySelectorAll('[data-component="delegation-row"]')].map((row) => row.textContent)).toEqual(NAMES.map((name) => expect.stringContaining(`Brief of ${name}.`)));
    expect(within(first).getByRole('link', { name: 'git.example/pull/7' })).toHaveAttribute('href', 'https://git.example/pull/7');
    expect(within(first).getByText(/verdict: pass/)).toBeInTheDocument();
    expect(within(second).getByRole('link', { name: 'design.example/new' })).toBeInTheDocument();
    expect(within(second).queryByText(/git\.example/)).toBeNull();
    expect(document.querySelectorAll('[data-component="delegation-row"]')).toHaveLength(6);
    expect(within(first).getByRole('link', { name: 'Open the run of Build a screen' })).toHaveAttribute('href', '/agents?view=playbooks&run=run-1');
  });

  it.each([403, 'offline'] as const)('without the runs (%s) it still groups the jobs, and shows no evidence', async (refuse) => {
    records = mixed();
    refuseRuns = refuse;
    show(<ViewLog />);
    await waitFor(() => expect(groups()).toHaveLength(2));
    expect(stepsOf(groups()[1]!)).toEqual(['1. design', '2. build', '3. check']);
    expect(document.body).not.toHaveTextContent('example/');
    expect(document.querySelector('[data-component="playbook-evidence"]')).toBeNull();
  });

  it('makes a link only of an address on the web', async () => {
    runs = [runOf('run-1', 1, { steps: [accepted('design', 'run-1', { screens: 'javascript:alert(1)' })] })];
    chat();
    fireEvent.click(await screen.findByRole('button', { name: /Build a screen/ }));
    expect(screen.getByText(/javascript:alert/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /javascript/ })).toBeNull();
  });
});

describe('trace.ac2: a preview starts nothing, and only the operator decides', () => {
  it('names the step without an agent, of a playbook and of a text that is not saved', async () => {
    show(<PlaybooksView />);
    fireEvent.click(await screen.findByRole('button', { name: /Build a screen mobile-feature, version 2/ }));
    const look = await screen.findByRole('list', { name: 'Who would get each step' });
    expect(within(look).getAllByRole('listitem').map((row) => row.textContent)).toEqual([expect.stringContaining('the design agent'), expect.stringContaining('the build agent'), expect.stringContaining('Nobody has check.')]);
    expect(screen.getByText('It cannot run now. This is only a look. Nothing was started.')).toBeInTheDocument();
    await click('Check a text that is not saved');
    fireEvent.change(screen.getByLabelText('The text of a playbook'), { target: { value: 'id: from-a-template' } });
    await click('Check');
    await waitFor(() => expect(screen.getAllByText('Nobody has check.')).toHaveLength(2));
    expect(posts).toEqual([]);
  });

  it('lets a peer start the version it saw, and gives it no button for the protected step', async () => {
    mayDecide = false;
    show(<PlaybooksView />);
    fireEvent.click(await screen.findByRole('button', { name: /Build a screen mobile-feature, version 2/ }));
    fireEvent.change(screen.getByLabelText('Issue that this work is for'), { target: { value: 'PAN-1' } });
    fireEvent.change(screen.getByLabelText(/^ticket/), { target: { value: 'https://tracker.example/1' } });
    fireEvent.change(screen.getByLabelText(/^phones/), { target: { value: '2' } });
    await click('Start version 2');
    expect(posts).toEqual([['/api/playbooks/runs', { playbook: 'mobile-feature', revision: 2, issueId: 'PAN-1', inputs: { ticket: 'https://tracker.example/1', phones: 2 } }]]);
    await waitFor(() => expect(screen.getByText('Step 1 of 3, design')).toBeInTheDocument());
    expect(window.location.search).toContain('run=run-1');
    cleanup();
    runs = [waiting()];
    show(<PlaybooksView />);
    expect(await screen.findByText('May check start?')).toBeInTheDocument();
    expect(screen.getByText('The person who runs this Overdeck decides, in their own sign-in.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Yes|No)/ })).toBeNull();
  });

  it('sends the answer of the operator with the question it belongs to', async () => {
    runs = [waiting()];
    chat();
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, start it' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Done'));
    expect(posts).toEqual([['/api/playbooks/runs/run-1/decide', { digest: 'digest-1', approve: true }]]);
    expect(screen.getByRole('button', { name: /Build a screen/ })).toHaveFocus();
  });

  it('says so when the server refuses the answer, and the question stays', async () => {
    runs = [waiting('go-on')];
    onDecide = () => Response.json({ code: 'not-allowed', error: 'secret' }, { status: 403 });
    chat();
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, go on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only the person who runs this Overdeck can decide this, in their own sign-in.');
    expect(screen.getByText('May check start?')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('secret');
  });
});

describe('a run in a conversation', () => {
  it('shows only what this conversation asked for, and asks for nothing without an issue', async () => {
    runs = [runOf('run-1', 1)];
    chat('conv-2');
    await waitFor(() => expect(paths()).toEqual(['/api/playbooks/runs?issueId=PAN-1&limit=20']));
    expect(document.querySelector('[data-component="playbooks-trace"]')).toBeNull();
    cleanup();
    show(<TracePlaybooks callerId="conv-1" issueId={null} live />);
    expect(paths()).toHaveLength(1);
  });

  it('names each condition that was not met, and tries that step again', async () => {
    runs = [runOf('run-1', 1, { state: 'stopped', triesLeft: 2, stop: { step: 'check', code: 'not-accepted', reason: 'x', unmet: ['check.verdict must be pass, and it is fail.'] } })];
    chat();
    expect(await screen.findByRole('list', { name: 'Conditions that were not met' })).toHaveTextContent('check.verdict must be pass, and it is fail.');
    expect(screen.getByRole('status')).toHaveTextContent('Stopped at check');
    await click('Try check again');
    expect(posts).toEqual([['/api/playbooks/runs/run-1/retry', {}]]);
  });

  it('cancels after a question', async () => {
    runs = [runOf('run-1', 1, { state: 'running', endedAt: null, steps: [step('design', { state: 'working' })] })];
    chat();
    fireEvent.click(await screen.findByRole('button', { name: /Build a screen/ }));
    await click('Cancel the run');
    expect(posts).toEqual([]);
    await act(async () => { fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel the run' })); });
    expect(posts).toEqual([['/api/playbooks/runs/run-1/cancel', {}]]);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Canceled'));
  });

  it('says what it cannot read on its page, and shows nothing private', async () => {
    refuseRuns = 'offline';
    show(<PlaybooksView />);
    expect(await screen.findByText(/The runs could not be loaded\./)).toBeInTheDocument();
    refuseRuns = null;
    await click('Try again');
    expect(await screen.findByText('Nothing has run yet.')).toBeInTheDocument();
    cleanup();
    refuseRuns = 403;
    show(<PlaybooksView />);
    expect(await screen.findByText('The playbooks are private. Ask the person who runs this Overdeck.')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('design.example');
  });
});
