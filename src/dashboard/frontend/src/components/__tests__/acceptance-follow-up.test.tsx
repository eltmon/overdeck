/**
 * PAN-7865: sending a failed criterion back from its row in Work.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}));

import type { FollowUpSummary } from '../acceptance-follow-up';
import { AcceptanceSummary, type AcceptanceCriterionStatus, type AcceptanceCriterionView } from '../factory-results';

const OLD = '1a2b3c4d'.padEnd(40, '0');
const HEAD = '9f8e7d6c'.padEnd(40, '0');
const EVAL = '11111111-1111-4111-8111-111111111111';
const URL_BASE = `/api/projects/proj/acceptance/PAN-1/${EVAL}/follow-up`;
const RUNS = { name: 'runs', expected: '1 run(s)', actual: '2 run(s)', passed: false };

function followUp(number: number, over: Partial<FollowUpSummary> = {}): FollowUpSummary {
  return {
    number, target: 'agent-pan-1', commit: OLD, evaluationId: 'old', scenarioDigest: 'sha256:a',
    observations: [RUNS, { name: 'met check', expected: 'x', actual: 'x', passed: true }],
    sentBy: 'conv-lead', createdAt: '2026-12-29T10:00:00.000Z', delivery: { state: 'delivered', reason: null }, answers: [], ...over,
  };
}

function criterion(status: AcceptanceCriterionStatus = 'failed', followUps: FollowUpSummary[] = []): AcceptanceCriterionView {
  return {
    itemId: 'intake', subItemId: 'intake.ac2', title: 'Retries once', scenarioId: 'retry-once', status, reason: null, receiptCount: 1, followUps,
    receipt: status === 'absent' ? null : {
      evaluationId: EVAL, scenarioDigest: 'sha256:a', replayOf: null, commit: HEAD, outcome: status === 'passed' ? 'pass' : 'fail', reason: null, detail: null,
      observations: [RUNS], startedAt: '2026-12-29T10:00:00.000Z', finishedAt: '2026-12-29T10:00:01.000Z', durationMs: 1000, evidence: [], dropped: [], replayable: false,
    },
  };
}

const READY = { id: 'agent-pan-1', kind: 'work', state: 'ready', detail: 'agent-pan-1 is running.', running: true };
const REVIEWER = { id: 'agent-pan-1-review', kind: 'other', state: 'ready', detail: 'agent-pan-1-review is stopped.', running: false };

function preview(over: Record<string, unknown> = {}) {
  return { owner: READY, ownerState: 'ready', candidates: [READY], alternatives: [], target: READY, message: 'ACCEPTANCE FOLLOW-UP 1 for PAN-1', series: [], refusal: null, ...over };
}
const HOLD = { ...READY, state: 'on-hold', detail: 'agent-pan-1 is on hold: paused.', running: false };
const ownerOnHold = preview({ owner: HOLD, ownerState: 'on-hold', candidates: [HOLD], alternatives: [REVIEWER], target: HOLD, refusal: { reason: 'on-hold', detail: HOLD.detail } });

function stored(number: number, outcome: unknown = { state: 'delivered', reason: null, at: 'x' }, answers: unknown[] = []) {
  return { record: { number, target: 'agent-pan-1' }, outcome, answers };
}

/** Stubs both routes; every POST takes the next answer. */
function stubRoutes(previewOf: (target: string | null) => Response | Promise<Response>, posts: Array<() => Response | Promise<Response>> = []) {
  const bodies: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://local');
    if (url.pathname !== URL_BASE) throw new Error(`unexpected fetch ${url}`);
    if (init?.method !== 'POST') return previewOf(url.searchParams.get('target'));
    bodies.push(JSON.parse(String(init.body)));
    const answer = posts.shift();
    if (!answer) throw new Error('unexpected POST');
    return answer();
  });
  vi.stubGlobal('fetch', fetchMock);
  return { bodies, fetchMock };
}

function render(c: AcceptanceCriterionView) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const counts = { passed: 0, failed: 0, absent: 0, stale: 0, unavailable: 0, [c.status]: 1 };
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  rtlRender(
    <AcceptanceSummary view={{ issueId: 'PAN-1', status: 'ready', head: { sha: HEAD, source: 'workspace' }, criteria: [c], counts, replays: [] }} projectKey="proj" variant="full" />,
    { wrapper },
  );
  return { invalidate };
}

async function openPreview(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('acceptance-send-back'));
  return screen.findByTestId('acceptance-follow-up-preview');
}
const send = () => screen.getByTestId('acceptance-follow-up-send');
const stateText = async () => (await screen.findByTestId('acceptance-follow-up-state')).textContent;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Send back to worker (PAN-7865)', () => {
  it('shows the target, its state and the message, and posts nothing before Send (ac1)', async () => {
    const user = userEvent.setup();
    const { bodies } = stubRoutes(() => Response.json(preview()), [() => Response.json({ status: 'sent', followUp: stored(1) })]);
    const { invalidate } = render(criterion());
    expect(screen.getByTestId('acceptance-send-back').textContent).toBe('Send back to worker');
    await openPreview(user);
    expect((await screen.findByTestId('acceptance-follow-up-target')).textContent).toBe('To: agent-pan-1 (running)');
    expect(screen.getByTestId('acceptance-follow-up-message').textContent).toBe('ACCEPTANCE FOLLOW-UP 1 for PAN-1');
    expect(bodies).toEqual([]);

    await user.click(send());
    expect(await stateText()).toBe('Follow-up 1 to agent-pan-1: delivered.');
    expect(bodies).toEqual([{ target: 'agent-pan-1', after: 0 }]);
    expect(screen.queryByTestId('acceptance-follow-up-preview')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('acceptance-send-back'));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['acceptance', 'proj'] });
  });

  it.each(['passed', 'stale', 'absent', 'unavailable'] as const)('gives a %s row no send button, but keeps its follow-ups (ac1)', (status) => {
    render(criterion(status, [followUp(1)]));
    expect(screen.queryByTestId('acceptance-send-back')).toBeNull();
    expect(screen.getByTestId('acceptance-follow-up')).toBeTruthy();
  });

  it.each([
    [{ ...READY, running: null }, 'state not known'],
    [{ ...READY, running: false }, 'stopped, sending starts it again'],
  ])('names the state of a ready target: %o', async (target, words) => {
    stubRoutes(() => Response.json(preview({ target })));
    render(criterion());
    await openPreview(userEvent.setup());
    expect((await screen.findByTestId('acceptance-follow-up-target')).textContent).toBe(`To: agent-pan-1 (${words})`);
  });

  it('shows why the owner cannot get it, and sends only to the agent the lead chose (ac2)', async () => {
    const user = userEvent.setup();
    const { bodies } = stubRoutes(
      (target) => Response.json(target === null ? ownerOnHold : { ...ownerOnHold, target: REVIEWER, refusal: null }),
      [() => Response.json({ status: 'sent', followUp: stored(1) })],
    );
    render(criterion());
    const panel = await openPreview(user);
    expect(await within(panel).findByText('No message can go to the responsible agent: agent-pan-1 is on hold: paused.')).toBeTruthy();
    expect(screen.queryByTestId('acceptance-follow-up-target')).toBeNull();
    expect(within(panel).getAllByRole('radio')).toHaveLength(1);
    expect(send().getAttribute('aria-disabled')).toBe('true');
    await user.click(send());
    expect(bodies).toEqual([]);

    await user.click(within(panel).getByRole('radio', { name: 'agent-pan-1-review (stopped, sending starts it again)' }));
    await waitFor(() => expect(send().getAttribute('aria-disabled')).toBe('false'));
    expect(screen.getByTestId('acceptance-follow-up-target').textContent).toContain('agent-pan-1-review');
    await user.click(send());
    await stateText();
    expect(bodies).toEqual([{ target: 'agent-pan-1-review', after: 0 }]);
  });

  it('offers the possible owners too when there is more than one', async () => {
    const worker = { ...READY, id: 'agent-pan-1-worker-1', kind: 'worker' };
    stubRoutes(() => Response.json(preview({
      owner: null, ownerState: 'ambiguous', candidates: [READY, worker], alternatives: [REVIEWER], target: null, refusal: { reason: 'ambiguous', detail: 'More than one.' },
    })));
    render(criterion());
    const panel = await openPreview(userEvent.setup());
    expect(await within(panel).findAllByRole('radio')).toHaveLength(3);
  });

  it('shows both attempts with their failures and that Overdeck does not repeat by itself (ac3)', async () => {
    const answer = { seq: 1, status: 'done' as const, commit: HEAD, at: 'x' };
    const second = followUp(2, { observations: [{ ...RUNS, actual: '3 run(s)' }], delivery: { state: 'unknown', reason: null } });
    stubRoutes(() => Response.json(preview({ series: [stored(1, undefined, [{ seq: 1, status: 'done', body: 'Fixed the dedupe.' }]), stored(2, null)] })));
    render(criterion('failed', [followUp(1, { answers: [answer] }), second]));
    const [first, next] = screen.getAllByTestId('acceptance-follow-up');
    expect(first?.textContent).toBe('Follow-up 1 · agent-pan-1 · revision 1a2b3c4d · delivered · Answer 1: doneruns · expected 1 run(s) · actual 2 run(s)');
    expect(next?.textContent).toContain('Follow-up 2 · agent-pan-1 · revision 1a2b3c4d · delivery not known');
    expect(next?.textContent).toContain('actual 3 run(s)');
    expect(screen.getByTestId('acceptance-follow-up-repeat').textContent).toBe('This check failed again after follow-up 2. Overdeck does not send it again by itself.');
    expect(screen.getByTestId('acceptance-send-back').textContent).toBe('Send again');

    await openPreview(userEvent.setup());
    expect((await screen.findByTestId('acceptance-follow-up-answer')).textContent).toBe('Answer 1 to follow-up 1: doneFixed the dedupe.');
  });

  it('tells a repeat for the same result from one that never went out or belongs to an older scenario', () => {
    render(criterion('failed', [followUp(1, { commit: HEAD })]));
    expect(screen.getByTestId('acceptance-follow-up-repeat').textContent).toBe('Follow-up 1 was already sent for this result.');
    cleanup();
    render(criterion('failed', [followUp(1, { delivery: { state: 'not-sent', reason: 'host is off' } })]));
    expect(screen.getByTestId('acceptance-follow-up').textContent).toContain('not sent: host is off');
    expect(screen.queryByTestId('acceptance-follow-up-repeat')).toBeNull();
    cleanup();
    render(criterion('failed', [followUp(1, { scenarioDigest: 'sha256:older' })]));
    expect(screen.queryByTestId('acceptance-follow-up-repeat')).toBeNull();
    expect(screen.getByTestId('acceptance-send-back').textContent).toBe('Send back to worker');
  });

  it('makes one POST for a double click (ac4)', async () => {
    const user = userEvent.setup();
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => { release = resolve; });
    const { bodies } = stubRoutes(() => Response.json(preview()), [() => held]);
    render(criterion());
    await openPreview(user);
    await waitFor(() => expect(send().getAttribute('aria-disabled')).toBe('false'));
    await user.dblClick(send());
    release(Response.json({ status: 'sent', followUp: stored(1) }));
    await stateText();
    expect(bodies).toHaveLength(1);
  });

  it('repeats a lost request with the same after and shows the follow-up that exists (ac4)', async () => {
    const user = userEvent.setup();
    const { bodies, fetchMock } = stubRoutes(() => Response.json(preview({ series: [stored(3, { state: 'not-sent', reason: 'off' })] })), [
      () => Promise.reject(new TypeError('network')),
      () => Response.json({ status: 'existing', followUp: stored(4) }),
    ]);
    render(criterion());
    await openPreview(user);
    await waitFor(() => expect(send().getAttribute('aria-disabled')).toBe('false'));
    await user.click(send());
    expect(await stateText()).toBe('No reply from Overdeck. Send again to check; the same follow-up is not sent twice.');
    window.dispatchEvent(new Event('focus'));
    await user.click(send());
    await waitFor(async () => expect(await stateText()).toBe('Follow-up 4 already exists (delivered). Nothing new was sent.'));
    expect(bodies).toEqual([{ target: 'agent-pan-1', after: 3 }, { target: 'agent-pan-1', after: 3 }]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST')).toHaveLength(1);
  });

  it.each([
    [() => Response.json({ status: 'refused', reason: 'in-flight', detail: 'A follow-up is being sent now.' }, { status: 409 }), 'Not sent: A follow-up is being sent now.'],
    [() => Response.json({ status: 'refused', reason: 'sender-not-allowed', detail: 'd' }, { status: 403 }), 'You do not have permission to send this.'],
    [() => Response.json({ error: 'follow-up-failed' }, { status: 500 }), 'Overdeck could not complete this. Send again to check; the same follow-up is not sent twice.'],
  ])('keeps the preview open and says why a send failed', async (answer, words) => {
    const user = userEvent.setup();
    stubRoutes(() => Response.json(preview()), [answer]);
    render(criterion());
    await openPreview(user);
    await waitFor(() => expect(send().getAttribute('aria-disabled')).toBe('false'));
    await user.click(send());
    expect(await stateText()).toBe(words);
    expect(screen.getByTestId('acceptance-follow-up-preview')).toBeTruthy();
  });

  it.each([
    [() => Response.json({ error: 'x' }, { status: 403 }), 'You do not have permission to send this.'],
    [() => Response.json(preview({ owner: null, ownerState: null, candidates: [], target: null, message: null, refusal: { reason: 'stale', detail: 'The commit moved.' } })), 'Not sent: The commit moved.'],
  ])('shows why there is no preview, and Send does nothing', async (answer, words) => {
    const user = userEvent.setup();
    const { bodies } = stubRoutes(answer);
    render(criterion());
    const panel = await openPreview(user);
    expect(await within(panel).findByText(words)).toBeTruthy();
    await user.click(send());
    expect(bodies).toEqual([]);
    await user.click(within(panel).getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByTestId('acceptance-send-back'));
  });
});
