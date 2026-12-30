/** PAN-8025: the one Start: what it sends, what it says about each answer, and what a press does. */
import { QueryClient } from '@tanstack/react-query';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState, Issue } from '../types';
import { pickupStateAnswer } from '../test-utils/pickupStateAnswer';
import { requestIssueStart, runIssueStart, startIssueKey, type PlanningEvent, type StartRequest } from './issueStart';
import { usePlanDialog } from './planDialogStore';
import { useStartWait } from './startWaitStore';
import { useResumeRecovery } from './resumeRecovery';
import { useDashboardStore } from './store';

type ToastData = {
  id?: string; description?: string; duration?: number; closeButton?: boolean;
  action?: { label: string; onClick: (event: { preventDefault: () => void }) => void };
};
/** What stands on the screen: one entry per toast ID, as sonner keeps it. */
const toasts = vi.hoisted(() => new Map<string, { kind: string; text: string; data: ToastData }>());
const shown = vi.hoisted(() => [] as string[]);
vi.mock('sonner', () => {
  const say = (kind: string) => (text: string, data: ToastData = {}) => {
    shown.push(text);
    toasts.set(data.id ?? text, { kind, text, data });
  };
  return { toast: { loading: say('loading'), success: say('success'), info: say('info'), error: say('error'), dismiss: (id: string) => toasts.delete(id) } };
});
vi.mock('./wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
vi.mock('./refresh-dashboard-state', () => ({ refreshDashboardState: vi.fn(async () => {}) }));

const WORK: StartRequest = { step: 'work' };
const plan = (auto: boolean, autoStart: boolean): StartRequest => ({ step: 'plan', auto, autoStart });

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const confirm = vi.fn(async (_options: { title?: string; message: string; confirmLabel?: string }) => true);
let deps: { queryClient: QueryClient; confirm: typeof confirm };

/** The two reads before and after the question; `fetchMock` sees only the rest. */
let readPickup: () => Promise<Response>;
let readFlywheel: () => Promise<Response>;
const pickupState = (constraint: unknown, state = {}) => pickupStateAnswer({ constraint }, state);

const posts = () => fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]);
const stream = (...events: unknown[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
const refusal = (error: string, status = 409, more = {}) => Response.json({ error, ...more }, { status });
const warning = () => Response.json({ requiresAcknowledgement: true, guardrails: { warnings: [{ message: 'Little memory is free' }, { message: 'Eight agents run' }] } }, { status: 409 });
const message = () => toasts.get('start-PAN-1');
const pressStartAgain = () => {
  const event = { preventDefault: vi.fn() };
  message()!.data.action!.onClick(event);
  expect(event.preventDefault).toHaveBeenCalled();
};

function seed(issue: Partial<Issue> | null, derived?: Partial<DerivedIssueState>) {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    issuesRaw: issue ? [{ id: 'PAN-1', identifier: 'PAN-1', title: 'Do it', status: 'Todo', labels: [], ...issue }] : [],
    derivedIssueStateByIssueId: derived ? { 'PAN-1': { issueId: 'PAN-1', state: 'backlog', ...derived } } : {},
  } as never);
}

beforeEach(() => {
  toasts.clear();
  shown.length = 0;
  fetchMock.mockReset();
  confirm.mockReset().mockResolvedValue(true);
  readPickup = async () => pickupState(null);
  readFlywheel = async () => Response.json({ run: 'running', lastTick: null });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (
    url.startsWith('/api/backlog/issue-state') ? readPickup() : url === '/api/flywheel/status' ? readFlywheel() : fetchMock(url, init)));
  useStartWait.getState().answer('cancel');
  deps = { queryClient: new QueryClient(), confirm };
  usePlanDialog.setState({ planDialogIssue: null });
  useResumeRecovery.getState().closeRecovery();
  seed({ hasPlan: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('runIssueStart: one message for each answer', () => {
  it.each([
    ['accepted', WORK, () => Response.json({ success: true }), ['Getting PAN-1 ready…', 'Started PAN-1. An agent is on it.'], 'started'],
    ['containers first', WORK, () => Response.json({ success: true, startingContainers: true }, { status: 202 }), ['Getting PAN-1 ready…', 'Started PAN-1. An agent begins when its containers are ready.'], 'started'],
    ['plan, then work', plan(true, true), () => stream({ type: 'started' }, { type: 'complete' }), ['Getting the planning of PAN-1 ready…', 'Planning PAN-1. Work starts by itself afterwards.'], 'planning'],
    ['plan only', plan(true, false), () => stream({ type: 'complete' }), ['Getting the planning of PAN-1 ready…', 'Planning PAN-1. You will be asked before work starts.'], 'planning'],
    ['plan with questions', plan(false, false), () => stream({ type: 'complete' }), ['Getting the planning of PAN-1 ready…', 'Planning PAN-1. It will ask you questions.'], 'planning'],
    ['already running', WORK, () => refusal('Agent agent-pan-1 is already starting or running.', 409, { code: 'AGENT_START_IN_FLIGHT' }), ['Getting PAN-1 ready…', 'PAN-1 is already starting or running.'], 'running'],
  ] as const)('%s', async (_name, request, answer, texts, outcome) => {
    fetchMock.mockResolvedValue(answer());
    await expect(runIssueStart(deps, 'PAN-1', request)).resolves.toBe(outcome);
    expect(shown).toEqual(texts);
    expect(toasts.size).toBe(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('sends the chosen model and harness, and the options of the plan window', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ success: true })).mockResolvedValueOnce(stream({ type: 'complete' }));
    await runIssueStart(deps, 'PAN-1', { step: 'work', model: 'claude-opus-5-6', harness: 'claude-code' });
    const options = { startDocker: true, workspaceLocation: 'remote', shadowMode: true, model: 'm', effort: 'max' } as const;
    await runIssueStart(deps, 'PAN-1', { step: 'plan', auto: false, autoStart: true, options });
    expect(posts()).toEqual([
      ['/api/agents', { issueId: 'PAN-1', model: 'claude-opus-5-6', harness: 'claude-code' }],
      ['/api/issues/PAN-1/start-planning', { ...options, auto: false, autoStart: true }],
    ]);
  });

  it('a warning asks, and "Start anyway" sends the same request with the acknowledgement', async () => {
    fetchMock.mockResolvedValueOnce(warning()).mockResolvedValueOnce(Response.json({ success: true }));
    confirm.mockImplementationOnce(async () => {
      expect(toasts.size).toBe(0);
      return true;
    });
    await expect(runIssueStart(deps, 'PAN-1', { step: 'work', model: 'm' })).resolves.toBe('started');
    expect(confirm).toHaveBeenCalledWith({ title: 'Start PAN-1 anyway?', message: 'Little memory is free\nEight agents run', confirmLabel: 'Start anyway' });
    expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1', model: 'm' }], ['/api/agents', { issueId: 'PAN-1', model: 'm', guardrailAcknowledged: true }]]);
    expect(message()?.text).toBe('Started PAN-1. An agent is on it.');
  });

  it('Cancel at a warning sends nothing more and says nothing more', async () => {
    fetchMock.mockResolvedValueOnce(warning());
    confirm.mockResolvedValueOnce(false);
    await expect(runIssueStart(deps, 'PAN-1', WORK)).resolves.toBe('declined');
    expect(posts()).toHaveLength(1);
    expect(toasts.size).toBe(0);
  });

  it.each([
    ['unsaved changes', () => refusal('Workspace /w has uncommitted changes', 409, { code: 'WORKSPACE_DIRTY' }), 'There are unsaved changes from earlier work.', "Commit or discard them in the issue's folder, then start again."],
    ['an unknown text with a hint', () => refusal('The book "Phone" is on hold.', 409, { hint: 'Release the book first.' }), 'The book "Phone" is on hold.', 'Release the book first.'],
    ['an unknown text', () => refusal('boom', 500), 'boom', "Start again. If it fails again, read the report on the issue's page."],
    ['no answer', () => new TypeError('Failed to fetch'), 'Overdeck did not answer.', 'Check that it is running, then start again.'],
  ] as const)('a refusal gives the reason and the next step, never "Start anyway": %s', async (_name, answer, reason, next) => {
    fetchMock.mockImplementation(async () => {
      const result = answer();
      if (result instanceof Error) throw result;
      return result;
    });
    await expect(runIssueStart(deps, 'PAN-1', WORK)).resolves.toBe('failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(message()).toMatchObject({
      kind: 'error', text: `PAN-1 did not start: ${reason}`,
      data: { description: next, duration: Infinity, closeButton: true, action: { label: 'Start again' } },
    });
  });

  it('a session that can go on opens the dialog that exists for it, which can send the start again', async () => {
    fetchMock.mockResolvedValue(refusal('x', 409, { lifecycle: { agentId: 'agent-pan-1', canResumeSession: true } }));
    await expect(runIssueStart(deps, 'PAN-1', { step: 'work', model: 'm' })).resolves.toBe('recovery');
    expect(useResumeRecovery.getState().request).toMatchObject({ kind: 'resumable', agentId: 'agent-pan-1' });
    expect(toasts.size).toBe(0);
  });

  it('no plan opens the plan window', async () => {
    fetchMock.mockResolvedValue(refusal('No workspace xBRIEF found for PAN-1', 422));
    await expect(runIssueStart(deps, 'PAN-1', WORK)).resolves.toBe('asks-how-to-plan');
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(toasts.size).toBe(0);
  });

  it.each([
    ['a refusal before the stream', () => refusal('The plan role has no model.', 422, { hint: 'Choose one under Settings.' }), 'The plan role has no model.'],
    ['an error event', () => stream({ type: 'started' }, { type: 'error', error: 'Codex authentication expired' }), 'The coding agent is not signed in.'],
    ['a stream that ends without the planner', () => stream({ type: 'started' }), 'Overdeck did not answer.'],
  ] as const)('a planning that fails says so, in the toast and in the plan window: %s', async (_name, answer, reason) => {
    fetchMock.mockResolvedValue(answer());
    const events: PlanningEvent[] = [];
    await expect(runIssueStart(deps, 'PAN-1', plan(true, true), (event) => events.push(event))).resolves.toBe('failed');
    expect(message()?.text).toBe(`PAN-1 did not start: ${reason}`);
    expect(events.filter((event) => event.type === 'error')).toEqual([{ type: 'error', problem: expect.objectContaining({ text: reason }) }]);
  });

  it.each([
    ['work', { step: 'work', model: 'm' } as StartRequest],
    ['automatic planning', plan(true, false)],
    ['planning with questions', plan(false, true)],
  ])('"Start again" sends the same request, and the failure text goes: %s', async (_name, request) => {
    fetchMock.mockResolvedValueOnce(refusal('boom', 500)).mockResolvedValueOnce(request.step === 'work' ? Response.json({ success: true }) : stream({ type: 'complete' }));
    await runIssueStart(deps, 'PAN-1', request);
    pressStartAgain();
    await vi.waitFor(() => expect(message()?.kind).toBe('success'));
    expect(posts()[1]).toEqual(posts()[0]);
    // A toast keeps what the state before it set, unless the new one names it.
    expect(message()!.data).toMatchObject({ description: undefined, action: undefined, duration: undefined, closeButton: undefined });
    expect(Object.keys(message()!.data)).toEqual(expect.arrayContaining(['description', 'action', 'duration', 'closeButton']));
  });
});

/** The question, once it is there. */
const asked = async () => {
  await vi.waitFor(() => expect(useStartWait.getState().question).not.toBeNull());
  return useStartWait.getState();
};

describe('requestIssueStart: what a press does', () => {
  it('sends nothing while a start of the issue runs, in this tab or another', async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const first = requestIssueStart(deps, 'PAN-1');
    await expect(requestIssueStart(deps, 'pan-1')).resolves.toBe('running');
    // The pending state belongs to the issue: no component holds it.
    expect(deps.queryClient.isMutating({ mutationKey: startIssueKey('PAN-1') })).toBe(1);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    answer(Response.json({ success: true }));
    await expect(first).resolves.toBe('started');
    expect(deps.queryClient.isMutating()).toBe(0);

    seed({ hasPlan: true }, { state: 'planned', start: { phase: 'preparing', step: 'work', at: '2026-12-29T12:00:00.000Z' } });
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('running');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['its row', { hasPlan: true }, undefined],
    ['its branch only (PAN-8011)', { hasPlan: false }, { state: 'planned' as const }],
  ])('starts the work of an issue with a plan in %s', async (_name, issue, derived) => {
    seed(issue, derived);
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    await expect(requestIssueStart(deps, 'PAN-1', { model: 'm' })).resolves.toBe('started');
    expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1', model: 'm' }]]);
  });

  it.each([['without a plan', {}], ['that is not loaded', null]])('asks how to plan an issue %s, and sends nothing', async (_name, issue) => {
    seed(issue);
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('asks-how-to-plan');
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks how to plan after the server found no plan, whatever the row says', async () => {
    fetchMock.mockResolvedValue(refusal('No workspace xBRIEF found', 422));
    await requestIssueStart(deps, 'PAN-1');
    usePlanDialog.setState({ planDialogIssue: null });
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('asks-how-to-plan');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    seed({ hasPlan: true }, { state: 'planned', start: { phase: 'failed', step: 'work', at: '2026-12-29T12:00:00.000Z', reason: 'No workspace xBRIEF found' } });
    deps.queryClient.clear();
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('asks-how-to-plan');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends a planning that failed in this tab again, with the same planner', async () => {
    seed({});
    fetchMock.mockResolvedValueOnce(stream({ type: 'error', error: 'boom' })).mockResolvedValueOnce(stream({ type: 'complete' }));
    await runIssueStart(deps, 'PAN-1', plan(false, true));
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('planning');
    expect(posts()[1]).toEqual(posts()[0]);
    expect(usePlanDialog.getState().planDialogIssue).toBeNull();
  });
});

describe('requestIssueStart: an issue that waits for another one (PAN-8032)', () => {
  const BLOCKED = { kind: 'blocked-by' as const, blockers: ['PAN-2'] };
  const AREA = { kind: 'zone-busy' as const, zone: 'map', zoneTitle: 'Map drawing', holder: 'PAN-3' };

  it.each([['an issue', BLOCKED], ['its code area', AREA]])('asks before it sends anything, and "Start anyway" starts it: %s', async (_name, constraint) => {
    readPickup = async () => pickupState(constraint);
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const start = requestIssueStart(deps, 'PAN-1', { model: 'm' });
    const { question, answer } = await asked();
    expect(question).toEqual({ issueId: 'PAN-1', reasons: [], constraint, unread: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toasts.size).toBe(0);
    answer('start');
    await expect(start).resolves.toBe('started');
    expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1', model: 'm' }]]);
  });

  it('Cancel sends nothing', async () => {
    readPickup = async () => pickupState(BLOCKED);
    const start = requestIssueStart(deps, 'PAN-1');
    (await asked()).answer('cancel');
    await expect(start).resolves.toBe('declined');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
  });

  const PAUSED = ' The Flywheel does not run now. It starts the issue when it runs again.';
  it.each<[string, unknown, () => Promise<Response>, string]>([
    ['one issue', BLOCKED, async () => Response.json({ run: 'running' }), 'PAN-1 starts when PAN-2 has landed.'],
    ['two issues', { ...BLOCKED, blockers: ['PAN-2', 'PAN-3'] }, async () => Response.json({ run: 'running' }), 'PAN-1 starts when PAN-2 and PAN-3 have landed.'],
    ['a code area, and no Flywheel', AREA, async () => Response.json({ run: 'idle' }), `PAN-1 starts when PAN-3 has landed.${PAUSED}`],
    ['a Flywheel that nobody can ask', BLOCKED, async () => Response.json({}, { status: 500 }), 'PAN-1 starts when PAN-2 has landed.'],
  ])('"Start when that has landed" releases it and starts no agent: %s', async (_name, constraint, flywheel, text) => {
    readPickup = async () => pickupState(constraint, { ready: false, released: false });
    readFlywheel = flywheel;
    fetchMock.mockResolvedValue(Response.json({ status: 'ok' }));
    const start = requestIssueStart(deps, 'PAN-1');
    (await asked()).answer('later');
    await expect(start).resolves.toBe('waits');
    expect(posts()).toEqual([['/api/backlog/sequence/labels', { issueId: 'PAN-1', ready: true, released: true }]]);
    expect(shown).toEqual([text]);
  });

  it('says why a release was refused', async () => {
    readPickup = async () => pickupState(BLOCKED);
    fetchMock.mockResolvedValue(refusal('GitHub did not answer', 502));
    const start = requestIssueStart(deps, 'PAN-1');
    (await asked()).answer('later');
    await expect(start).resolves.toBe('failed');
    expect(shown).toEqual(['GitHub did not answer']);
  });

  it('two presses send one start', async () => {
    fetchMock.mockImplementation(async () => Response.json({ success: true }));
    const free = await Promise.all([requestIssueStart(deps, 'PAN-1'), requestIssueStart(deps, 'PAN-1')]);
    expect([...free].sort()).toEqual(['running', 'started']);
    expect(posts()).toHaveLength(1);

    readPickup = async () => pickupState(BLOCKED);
    const both = Promise.all([requestIssueStart(deps, 'PAN-1'), requestIssueStart(deps, 'PAN-1')]);
    // The second question answers the first one with "cancel".
    await asked();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    useStartWait.getState().answer('start');
    expect((await both).sort()).toEqual(['declined', 'started']);
    expect(posts()).toHaveLength(2);
  });
});

const PARKED = 'It was set aside, so nothing starts it by itself. It keeps that mark.';
const RULED_OUT = 'It was ruled out, so nothing starts it by itself. It keeps that mark.';
const OBJECTION = 'The planner objected to it and waits for your decision.';

describe('requestIssueStart: an issue that is held back (PAN-8078)', () => {
  it.each<[string, Partial<Issue>, Partial<DerivedIssueState> | undefined, object, string]>([
    ['parked, by its row', { labels: ['parked'] }, undefined, {}, PARKED],
    ['parked, by its state', {}, { state: 'parked' }, {}, PARKED],
    ['parked, by the server', {}, undefined, { parked: true }, PARKED],
    ['ruled out, by its row', { labels: ['vetoed'] }, undefined, {}, RULED_OUT],
    ['ruled out, by the server', {}, undefined, { vetoed: true }, RULED_OUT],
    ['objected to, by its row', { labels: ['objection'] }, undefined, {}, OBJECTION],
    ['objected to, by the server', {}, undefined, { objection: true }, OBJECTION],
  ])('asks once and names the reason: %s', async (_name, issue, derived, server, reason) => {
    seed({ hasPlan: true, ...issue }, derived);
    readPickup = async () => pickupState(null, server);
    const no = requestIssueStart(deps, 'PAN-1');
    const first = await asked();
    expect(first.question).toEqual({ issueId: 'PAN-1', reasons: [reason], constraint: null, unread: false });
    first.answer('cancel');
    await expect(no).resolves.toBe('declined');
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const yes = requestIssueStart(deps, 'PAN-1');
    (await asked()).answer('start');
    await expect(yes).resolves.toBe('started');
    // One start, and no write of a label: the mark stays.
    expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1' }]]);
    expect(useStartWait.getState().question).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks once for a parked issue that also waits, with every reason', async () => {
    seed({ hasPlan: true, labels: ['parked'] });
    const constraint = { kind: 'blocked-by', blockers: ['PAN-2'] };
    readPickup = async () => pickupState(constraint, { parked: true, vetoed: true, objection: true });
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const start = requestIssueStart(deps, 'PAN-1');
    const { question, answer } = await asked();
    expect(question).toEqual({ issueId: 'PAN-1', reasons: [PARKED, RULED_OUT, OBJECTION], constraint, unread: false });
    answer('start');
    await expect(start).resolves.toBe('started');
    expect(posts()).toHaveLength(1);
  });

  it('asks before the plan window of a held issue without a plan, and reads nothing', async () => {
    seed({ labels: ['vetoed'] });
    readPickup = vi.fn(readPickup);
    const no = requestIssueStart(deps, 'PAN-1');
    const first = await asked();
    expect(first.question).toEqual({ issueId: 'PAN-1', reasons: [RULED_OUT], constraint: null, unread: false });
    first.answer('cancel');
    await expect(no).resolves.toBe('declined');
    expect(usePlanDialog.getState().planDialogIssue).toBeNull();

    const yes = requestIssueStart(deps, 'PAN-1');
    (await asked()).answer('start');
    await expect(yes).resolves.toBe('asks-how-to-plan');
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(readPickup).not.toHaveBeenCalled();
  });

  it('an ordinary issue starts without a question; without a plan it reads nothing', async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const ask = vi.fn();
    const stop = useStartWait.subscribe(({ question }) => { if (question) ask(); });
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('started');
    seed({});
    readPickup = vi.fn(readPickup);
    void requestIssueStart(deps, 'PAN-1');
    // In the same turn as the press.
    expect(usePlanDialog.getState().planDialogIssue?.identifier).toBe('PAN-1');
    expect(readPickup).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    stop();
  });
});

describe('requestIssueStart: an epic (PAN-8078)', () => {
  it.each<[string, Partial<Issue>, object]>([
    ['by its label', { labels: ['Epic'] }, {}],
    ['by its title, without a plan', { title: '[EPIC] Maps', hasPlan: false }, {}],
    ['by the server only, and parked', { labels: ['parked'] }, { epic: true }],
  ])('sends nothing for an epic, asks nothing and says why: %s', async (_name, issue, server) => {
    seed({ hasPlan: true, ...issue });
    readPickup = async () => pickupState({ kind: 'blocked-by', blockers: ['PAN-2'] }, server);
    const ask = vi.fn();
    const stop = useStartWait.subscribe(({ question }) => { if (question) ask(); });
    await expect(requestIssueStart(deps, 'PAN-1')).resolves.toBe('declined');
    stop();
    expect(ask).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(usePlanDialog.getState().planDialogIssue).toBeNull();
    expect(message()).toMatchObject({ kind: 'info', text: 'PAN-1 is an epic and is never started. Its child issues are built instead.' });
  });
});

describe('requestIssueStart: a wait that could not be checked (PAN-8078)', () => {
  const UNREAD = { issueId: 'PAN-1', reasons: [], constraint: null, unread: true };

  it.each<[string, () => Promise<Response>]>([
    ['the request fails', async () => Response.json({}, { status: 500 })],
    ['the body is not valid', async () => Response.json({ ok: true })],
    ['no answer in 3 seconds', () => new Promise(() => {})],
    ['the server could not check', async () => pickupStateAnswer({ constraintUnread: true })],
  ])('says that it could not check, and sends nothing before an answer: %s', async (_name, read) => {
    vi.useFakeTimers();
    readPickup = read;
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const start = requestIssueStart(deps, 'PAN-1');
    await vi.advanceTimersByTimeAsync(3_000);
    const { question, answer } = useStartWait.getState();
    expect(question).toEqual(UNREAD);
    expect(fetchMock).not.toHaveBeenCalled();
    answer('start');
    await expect(start).resolves.toBe('started');
    expect(posts()).toEqual([['/api/agents', { issueId: 'PAN-1' }]]);
  });

  it('waits the whole 3 seconds before it says so', async () => {
    vi.useFakeTimers();
    readPickup = () => new Promise(() => {});
    const start = requestIssueStart(deps, 'PAN-1');
    await vi.advanceTimersByTimeAsync(2_900);
    expect(useStartWait.getState().question).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    useStartWait.getState().answer('cancel');
    await expect(start).resolves.toBe('declined');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names what the page knows in the same question', async () => {
    seed({ hasPlan: true, labels: ['parked'] });
    readPickup = async () => Response.json({}, { status: 500 });
    const start = requestIssueStart(deps, 'PAN-1');
    const { question, answer } = await asked();
    expect(question).toEqual({ ...UNREAD, reasons: [PARKED] });
    answer('cancel');
    await start;
  });

  /** A press whose first read hangs, up to the question about it. */
  const hanging = async () => {
    vi.useFakeTimers();
    const reads = vi.fn<() => Promise<Response>>(() => new Promise(() => {}));
    readPickup = reads;
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    const start = requestIssueStart(deps, 'PAN-1');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(useStartWait.getState().question).toEqual(UNREAD);
    expect(reads).toHaveBeenCalledTimes(1);
    return { start, reads };
  };

  it('"Try again" sends a new request while the first one hangs, and a free issue starts at once', async () => {
    const { start, reads } = await hanging();
    reads.mockImplementation(async () => pickupState(null));
    useStartWait.getState().answer('again');
    await expect(start).resolves.toBe('started');
    expect(reads).toHaveBeenCalledTimes(2);
    expect(useStartWait.getState().question).toBeNull();
    expect(posts()).toHaveLength(1);
  });

  it('"Try again" asks about what it finds', async () => {
    const { start, reads } = await hanging();
    const constraint = { kind: 'blocked-by', blockers: ['PAN-2'] };
    reads.mockImplementation(async () => pickupState(constraint, { objection: true }));
    useStartWait.getState().answer('again');
    await vi.advanceTimersByTimeAsync(0);
    expect(useStartWait.getState().question).toEqual({ issueId: 'PAN-1', reasons: [OBJECTION], constraint, unread: false });
    useStartWait.getState().answer('cancel');
    await expect(start).resolves.toBe('declined');
  });

  it('"Try again" says it again when that read hangs too', async () => {
    const { start, reads } = await hanging();
    useStartWait.getState().answer('again');
    await vi.advanceTimersByTimeAsync(2_900);
    expect(useStartWait.getState().question).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(useStartWait.getState().question).toEqual(UNREAD);
    expect(reads).toHaveBeenCalledTimes(2);
    useStartWait.getState().answer('cancel');
    await expect(start).resolves.toBe('declined');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
