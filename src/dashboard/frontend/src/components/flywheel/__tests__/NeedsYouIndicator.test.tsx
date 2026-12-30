/**
 * PAN-5292 WI-E2 — the top bar's "Needs you · N" button and panel. N is
 * useNeedsYouItems().length (PAN-5287 D-8); the cases before the last mock the
 * selector, and the last runs the real one against a malformed Flywheel body.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildNeedsYouItems, type NeedsYouItem } from '../../../lib/selectors/needsYou';
import type { PendingInputSubject } from '../../../lib/store';
import { flywheelStatus, renderWithQuery, stubFetch } from './fixtures';

const mocks = vi.hoisted(() => ({ items: null as NeedsYouItem[] | null, live: null as NeedsYouItem[] | null }));

vi.mock('../../../lib/selectors/needsYou', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/selectors/needsYou')>();
  const { useAskUserQuestionUiStore: answers } = await import('../../../lib/askUserQuestionUiStore');
  /** `mocks.live` without the questions that were answered here. */
  const useLive = (items: NeedsYouItem[]) => {
    const answered = answers((s) => s.answeredToolUseIds);
    return items.filter(({ subject }) => !answered.has(subject?.pendingAskUserQuestion?.toolUseId ?? ''));
  };
  return {
    ...actual,
    // Each test fixes `mocks.items` before rendering, so the hook call order is stable.
    useNeedsYouItems: (opts?: { projectKey?: string }) => (mocks.live ? useLive(mocks.live) : mocks.items ?? actual.useNeedsYouItems(opts)),
  };
});

import { beginFirstAnswers, keepNeedsYouCount, lastNeedsYouCount, NO_ISSUE_STATE_GAPS, useNeedsYouPush } from '../../../lib/needsYouPush';
import { useAskUserQuestionUiStore } from '../../../lib/askUserQuestionUiStore';
import { useConnectionState } from '../../../lib/connectionState';
import { useAnswerDrafts } from '../../../lib/needsYou/answerDrafts';
import { useAnswerErrors } from '../../../lib/needsYou/answerErrors';
import { NeedsYouIndicator } from '../NeedsYouIndicator';

const PROJECTS = [
  { key: 'od-registry', name: 'overdeck', path: '/p/overdeck' },
  { key: 'dfai', name: 'DFAI', path: '/p/dfai' },
];

function item(key: string, overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return { key, kind: 'issue', title: key, ask: `ask for ${key}`, open: vi.fn(), ...overrides };
}

function renderIndicator(items: NeedsYouItem[]) {
  mocks.items = items;
  stubFetch((url) => (url === '/api/registered-projects' ? Response.json(PROJECTS) : undefined));
  return renderWithQuery(<NeedsYouIndicator />);
}

describe('NeedsYouIndicator (PAN-5292 WI-E2)', () => {
  afterEach(() => {
    mocks.items = null;
    useNeedsYouPush.setState({ gaps: NO_ISSUE_STATE_GAPS, firstAnswers: null });
    window.localStorage.clear();
    vi.unstubAllGlobals();
  });

  it.each([0, 1, 4])('shows the selector count %i, including zero', (n) => {
    renderIndicator(Array.from({ length: n }, (_, i) => item(`issue:PAN-${i + 1}`)));
    const trigger = screen.getByTestId('flywheel-needs-you-indicator');
    expect(trigger).toHaveTextContent(`Needs you · ${n}`);
    expect(trigger).toHaveAttribute('aria-label', `${n} thing${n === 1 ? '' : 's'} need you`);
  });

  it('names old and unreadable projects apart, without a "+" (PAN-7680)', () => {
    useNeedsYouPush.setState({ gaps: { waiting: [], failed: [], old: [{ key: 'a', name: 'A' }], unreadable: [{ key: 'b', name: 'B' }] } });
    renderIndicator([item('issue:PAN-1')]);
    const trigger = screen.getByTestId('flywheel-needs-you-indicator');
    expect(trigger).toHaveTextContent('Needs you · 1');
    expect(trigger).not.toHaveTextContent('1+');
    fireEvent.click(trigger);
    expect(screen.getByTestId('needs-you-pending')).toHaveTextContent('1 project not checked lately; B could not be checked.');
    expect(trigger).toHaveAttribute('aria-label', '1 thing need you. 1 project not checked lately; B could not be checked.');
  });

  it('opens the Home of an unreadable project from the panel (PAN-7746)', () => {
    useNeedsYouPush.setState({ gaps: { ...NO_ISSUE_STATE_GAPS, unreadable: [{ key: 'dfai', name: 'DFAI' }] } });
    renderIndicator([item('issue:PAN-1')]);
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    const name = screen.getByRole('button', { name: 'DFAI' });
    fireEvent.click(name);
    expect(window.location.pathname).toBe('/command-deck/dfai');
    expect(screen.queryByTestId('needs-you-panel')).toBeNull();
    window.history.pushState({}, '', '/');
  });

  it.each([
    ['is still being read', { waiting: [{ key: 'dfai', name: 'DFAI' }], failed: [], old: [], unreadable: [] }, 'Not complete: still reading DFAI.'],
    ['could not be read', { waiting: [], failed: [{ key: 'dfai', name: 'DFAI' }], old: [], unreadable: [] }, 'Not complete: could not read DFAI.'],
  ])('one project that %s never hides the number of the others, and is named (PAN-7255)', (_case, gaps, line) => {
    useNeedsYouPush.setState({ gaps });
    const { unmount } = renderIndicator([item('issue:PAN-1'), item('issue:PAN-2')]);
    const trigger = screen.getByTestId('flywheel-needs-you-indicator');
    expect(trigger).toHaveTextContent('Needs you · 2+');
    expect(trigger).toHaveAttribute('title', line);
    expect(trigger).toHaveAttribute('aria-label', `2 things need you. ${line}`);
    fireEvent.click(trigger);
    expect(screen.getByTestId('needs-you-pending')).toHaveTextContent(line);
    unmount();

    renderIndicator([]);
    expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent('Needs you · –');
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    expect(screen.getByText('Nothing known needs you right now.')).toBeInTheDocument();
    expect(screen.queryByText('Nothing needs you right now.')).toBeNull();
  });

  describe('until every source has answered once (PAN-7795)', () => {
    const trigger = () => screen.getByTestId('flywheel-needs-you-indicator');
    const number = () => screen.getByTestId('needs-you-count');

    it('shows the last number in grey, neutral, and then the complete one', () => {
      keepNeedsYouCount(4);
      beginFirstAnswers();
      renderIndicator([item('issue:PAN-1')]);
      expect(number()).toHaveTextContent(/^4$/);
      expect(number()).toHaveClass('text-muted-foreground', 'tabular-nums');
      expect(trigger().className).not.toMatch(/state-needs-you/);
      expect(screen.getByTestId('needs-you-dot')).toHaveClass('bg-state-waiting');
      expect(trigger()).toHaveAttribute('aria-label', 'Still reading what needs you. Last time it was 4.');
      expect(trigger()).toHaveAttribute('title', 'Still reading what needs you. Last time it was 4.');
      expect(lastNeedsYouCount()).toBe(4);

      act(() => useNeedsYouPush.setState({ firstAnswers: null }));
      expect(number()).toHaveTextContent(/^1$/);
      expect(number()).not.toHaveClass('text-muted-foreground');
      expect(trigger()).toHaveClass('badge-border-state-needs-you');
      expect(trigger()).toHaveAttribute('aria-label', '1 thing need you');
      expect(lastNeedsYouCount()).toBe(1);
    });

    it.each([['no last number', undefined], ['a last number of 0', 0]])('shows no number with %s, and keeps its room', (_case, last) => {
      if (last !== undefined) keepNeedsYouCount(last);
      beginFirstAnswers();
      renderIndicator([item('issue:PAN-1')]);
      expect(number()).toBeEmptyDOMElement();
      expect(number()).toHaveClass('inline-block', 'min-w-[1ch]');
      expect(within(trigger()).getByText('·')).toHaveClass('invisible');
      expect(trigger()).toHaveAttribute('aria-label', 'Still reading what needs you.');
    });

    it('does not keep a number that is not complete', () => {
      keepNeedsYouCount(4);
      useNeedsYouPush.setState({ firstAnswers: { state: 'partial', reading: [], failed: ['questions'] } });
      renderIndicator([item('issue:PAN-1')]);
      expect(number()).toHaveTextContent(/^1\+$/);
      expect(trigger()).toHaveAttribute('aria-label', '1 thing need you. Not complete: could not read questions.');
      act(() => useNeedsYouPush.setState({ firstAnswers: null, gaps: { ...NO_ISSUE_STATE_GAPS, waiting: [{ key: 'dfai', name: 'DFAI' }] } }));
      expect(lastNeedsYouCount()).toBe(4);
    });

    it('says only what is missing when nothing is known', () => {
      useNeedsYouPush.setState({ firstAnswers: { state: 'partial', reading: [], failed: ['questions'] } });
      renderIndicator([]);
      expect(number()).toHaveTextContent(/^–$/);
      expect(trigger()).toHaveAttribute('aria-label', 'Not complete: could not read questions.');
    });
  });

  it('hides the "Needs you · " words below sm while keeping the full text content (PAN-5585)', () => {
    renderIndicator(Array.from({ length: 3 }, (_, i) => item(`issue:PAN-${i + 1}`)));
    const trigger = screen.getByTestId('flywheel-needs-you-indicator');
    expect(trigger).toHaveTextContent('Needs you · 3');
    expect(within(trigger).getByText('Needs you ·')).toHaveClass('max-sm:hidden');
  });

  it('turns amber only when something needs you', () => {
    const { unmount } = renderIndicator([]);
    const quiet = screen.getByTestId('flywheel-needs-you-indicator');
    expect(quiet.className).not.toMatch(/state-needs-you/);
    expect(screen.getByTestId('needs-you-dot')).toHaveClass('bg-state-waiting');
    unmount();

    renderIndicator([item('issue:PAN-1')]);
    const loud = screen.getByTestId('flywheel-needs-you-indicator');
    expect(loud).toHaveClass('badge-border-state-needs-you', 'badge-bg-state-needs-you');
    expect(screen.getByTestId('needs-you-dot')).toHaveClass('bg-state-needs-you');
  });

  it('opens a row through its own open() once and closes the panel', () => {
    const first = item('issue:PAN-1', { title: 'PAN-1 — First' });
    const second = item('issue:PAN-2', { title: 'PAN-2 — Second' });
    renderIndicator([first, second]);

    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    fireEvent.click(screen.getByRole('button', { name: /^PAN-2 — Second/ }));

    expect(second.open).toHaveBeenCalledTimes(1);
    expect(first.open).not.toHaveBeenCalled();
    expect(screen.queryByTestId('needs-you-panel')).toBeNull();
  });

  it('groups items under their project display name and puts project-less ones under Other', async () => {
    renderIndicator([
      item('issue:PAN-1', { title: 'PAN-1 — Overdeck work', projectKey: 'od-registry' }),
      item('flywheel:abc', { kind: 'flywheel', title: 'Flywheel', ask: 'decide the scope' }),
      item('conversation:fort', { title: 'Fort 3D', projectKey: 'dfai' }),
    ]);
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));

    await waitFor(() => expect(screen.getByRole('group', { name: 'overdeck' })).toBeInTheDocument());
    expect(within(screen.getByRole('group', { name: 'overdeck' })).getByText('PAN-1 — Overdeck work')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'DFAI' })).getByText('Fort 3D')).toBeInTheDocument();
    const other = screen.getByRole('group', { name: 'Other' });
    expect(within(other).getByText('Flywheel')).toBeInTheDocument();
    expect(within(other).getByText('decide the scope')).toBeInTheDocument();
    expect(screen.getAllByTestId('needs-you-group').map((group) => group.getAttribute('aria-label'))).toEqual([
      'overdeck',
      'DFAI',
      'Other',
    ]);
  });

  it('says nothing needs you at zero and opens Activity from the footer', () => {
    window.history.replaceState(null, '', '/');
    renderIndicator([]);
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    expect(screen.getByTestId('needs-you-panel')).toHaveTextContent('Nothing needs you right now.');
    fireEvent.click(screen.getByRole('button', { name: 'Open Activity' }));
    expect(window.location.pathname).toBe('/activity');
    expect(window.location.search).toBe('?view=feed');
    expect(screen.queryByTestId('needs-you-panel')).toBeNull();
  });

  it('renders "Needs you · 0" with the real selector when the Flywheel answers 200 {}', async () => {
    // It renders in the top bar on every page: a throw here reaches the root
    // error boundary and blanks the whole dashboard (caught by tests/e2e).
    mocks.items = null;
    const fetchMock = stubFetch(() => undefined);
    renderWithQuery(<NeedsYouIndicator />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/flywheel/status')).toBe(true));
    expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent('Needs you · 0');
  });

  it('shows how long a row has been waiting (PAN-5293 F-D23)', () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    renderIndicator([
      item('issue:PAN-1', { ask: 'Approve the plan', since: ago(5) }),
      item('issue:PAN-3', { ask: 'Allow', since: ago(125) }),
      item('issue:PAN-4', { ask: 'Push', since: ago(3 * 24 * 60 + 5) }),
      item('issue:PAN-2', { ask: 'Answer' }),
    ]);
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    const [dated, hours, days, undated] = screen.getAllByTestId('needs-you-row-subline');
    expect(dated).toHaveTextContent('Approve the plan · waiting for 5 min');
    expect(hours).toHaveTextContent('Allow · waiting for 2 h');
    expect(days).toHaveTextContent('Push · waiting for 3 days');
    expect(undated).toHaveTextContent('Answer');
    expect(undated.textContent).not.toContain('waiting');
  });

  it('shows no external-link icon on a row with a target, since it opens the Flywheel card, not the link', () => {
    renderIndicator([
      item('flywheel:decide-x', { kind: 'flywheel', title: 'MIN-1157', target: 'https://linear.app/x' }),
      item('issue:PAN-1'),
    ]);
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    const rows = screen.getAllByTestId('needs-you-row');
    expect(within(rows[0]!).queryByTestId('needs-you-row-external')).toBeNull();
    expect(within(rows[1]!).queryByTestId('needs-you-row-external')).toBeNull();
  });

  it('lists both MIN-1157 asks with the real selector, strips the target from the subline, and opens the first on the Flywheel page, not its target', async () => {
    mocks.items = null;
    const base = flywheelStatus();
    const lastTick = {
      ...base.lastTick!,
      needsYou: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>; MIN-1157 decide B',
      needsYouItems: [
        { text: 'MIN-1157 decide A <https://linear.app/x/issue/MIN-1157>' },
        { text: 'MIN-1157 decide B' },
      ],
    };
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    stubFetch((url) => {
      if (url === '/api/flywheel/status') return Response.json({ ...base, lastTick });
      if (url === '/api/conversations/pending-input') return Response.json([]);
      if (url === '/api/agent-requests') return Response.json({ requests: [] });
      if (url === '/api/fleet/needs-you') return Response.json({ machines: [], unreachable: [] });
      if (url === '/api/disk-alert') return Response.json({ level: 'ok' });
      return undefined;
    });
    renderWithQuery(<NeedsYouIndicator />);

    await waitFor(() => expect(screen.getByTestId('flywheel-needs-you-indicator')).toHaveTextContent('Needs you · 2'));
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    const rows = screen.getAllByTestId('needs-you-row');
    expect(rows).toHaveLength(2);
    for (const subline of screen.getAllByTestId('needs-you-row-subline')) {
      expect(subline.textContent).not.toContain('<https');
    }

    fireEvent.click(rows[0]!);
    expect(openSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/flywheel');
    openSpy.mockRestore();
  });

  it('opens a conversation permission the card cannot show in its terminal (PAN-5293 F-D23, PAN-6014)', () => {
    window.history.replaceState(null, '', '/');
    const subject = {
      agentId: 'conv-alpha',
      source: 'conversation',
      kinds: ['permission'],
      permissionRequestIds: ['perm-1'],
      permissionView: 'terminal',
      conversationTitle: 'Alpha',
      since: new Date(Date.now() - 60_000).toISOString(),
    } as unknown as PendingInputSubject;
    const items = buildNeedsYouItems({
      subjects: [subject],
      resolution: { answeredToolUseIds: new Set(), dismissedSubjectIds: new Set(), resolvedPlanToolUseIds: new Set(), dismissedPlanSubjectIds: new Set() },
      derived: {},
      flywheelRows: [],
      decisions: [],
      issueTitles: new Map(),
      projectOf: { issue: () => undefined, conversation: () => undefined },
    } as unknown as Parameters<typeof buildNeedsYouItems>[0]);
    renderIndicator(items);
    fireEvent.click(screen.getByTestId('flywheel-needs-you-indicator'));
    fireEvent.click(screen.getByRole('button', { name: /^Alpha/ }));
    expect(window.location.pathname).toBe('/conv/conv-alpha');
    expect(window.location.search).toContain('view=terminal');
  });

  describe('answering in the panel (PAN-8026)', () => {
    const asking = (n: number, over: Partial<NeedsYouItem> = {}): NeedsYouItem => {
      const subject = {
        agentId: `agent-pan-${n}`, source: 'agent', issueId: `PAN-${n}`, kinds: ['askUserQuestion'], permissionRequestIds: [], since: '',
        pendingAskUserQuestion: { toolUseId: `tu-${n}`, askedAt: '', questions: [{ question: `Question of ${n}?`, options: [{ label: `Left ${n}` }, { label: `Right ${n}` }] }] },
      } as unknown as PendingInputSubject;
      return item(`issue:PAN-${n}`, { kind: 'pending-input', title: `PAN-${n} — Title`, issueId: `PAN-${n}`, subject, subjects: [subject], ...over });
    };
    const trigger = () => screen.getByTestId('flywheel-needs-you-indicator');
    const panel = () => screen.queryByRole('dialog', { name: 'Needs you' });

    /** The real list drops an answered question at once and shows it again after a failure. */
    function renderAnswerable(items: NeedsYouItem[], answer: () => Response) {
      mocks.live = items;
      mocks.items = items;
      const fetchMock = stubFetch((url) => (url === '/api/registered-projects' ? Response.json(PROJECTS) : url.endsWith('/answer-question') ? answer() : undefined));
      renderWithQuery(<NeedsYouIndicator />);
      trigger().focus();
      fireEvent.click(trigger());
      return fetchMock;
    }

    beforeEach(() => {
      window.history.replaceState(null, '', '/home');
      useConnectionState.setState({ serverReachable: true, streamLive: true, liveSnapshot: true, hasSnapshot: true, restarting: false, sessionAuthFailed: false });
      useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set() });
      useAnswerDrafts.setState({ questions: {}, plans: {} });
      useAnswerErrors.setState({ errors: {} });
    });
    afterEach(() => { mocks.live = null; });

    it('shows the choices of the first question, sends the answer and stays open on the same page', async () => {
      const fetchMock = renderAnswerable([item('issue:PAN-9'), asking(1), asking(2)], () => Response.json({ success: true, deliveryOk: true }));
      expect(trigger()).toHaveAttribute('aria-haspopup', 'dialog');
      expect(panel()).toHaveFocus();
      expect(screen.getByText('Question of 1?')).toBeInTheDocument();
      expect(screen.getAllByTestId('question-card')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: /Right 1/ }));
      const send = screen.getByRole('button', { name: 'Send' });
      send.focus();
      fireEvent.click(send);
      await waitFor(() => expect(fetchMock.mock.calls.find(([url]) => url === '/api/agents/agent-pan-1/answer-question')?.[1]?.body).toBe(JSON.stringify({ answers: ['Right 1'], toolUseId: 'tu-1' })));
      expect(screen.queryByText('PAN-1 — Title')).toBeNull();
      expect(screen.getByText('PAN-2 — Title')).toBeInTheDocument();
      expect(panel()).toHaveFocus();
      expect(window.location.pathname).toBe('/home');
    });

    it('comes back with the reason, on the open card, when the answer did not arrive', async () => {
      renderAnswerable([asking(1), asking(2)], () => Response.json({ success: true, deliveryOk: false, failure: 'pane gone' }));
      fireEvent.click(screen.getByRole('button', { name: /Left 1/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await within(panel()!).findByRole('alert')).toHaveTextContent('Your answer did not arrive: pane gone');
      expect(screen.getByRole('button', { name: /Left 1/ })).toHaveAttribute('aria-pressed', 'true');
    });

    it('opens one card at a time, and Answer closes it again', () => {
      renderAnswerable([asking(1), asking(2)], () => Response.json({}));
      const second = screen.getByRole('button', { name: 'Answer PAN-2 — Title' });
      expect(second).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(second);
      expect(screen.getByText('Question of 2?')).toBeInTheDocument();
      expect(screen.queryByText('Question of 1?')).toBeNull();
      expect(screen.getByRole('button', { name: 'Answer PAN-1 — Title' })).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(second);
      expect(screen.queryByTestId('question-card')).toBeNull();
    });

    it('Escape in the text box keeps the panel; the next one closes it and returns the focus', () => {
      const behind = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
      window.addEventListener('keydown', behind);
      renderAnswerable([asking(1)], () => Response.json({}));
      const box = screen.getByLabelText('Your answer');
      box.focus();
      fireEvent.keyDown(box, { key: 'Escape' });
      expect(panel()).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(panel()).toBeNull();
      expect(trigger()).toHaveFocus();
      // The issue drawer behind the panel skips a prevented Escape, so neither key closes it.
      expect(behind.mock.results.map(({ value }) => value)).toEqual([true, true]);
      window.removeEventListener('keydown', behind);
    });

    it('an Escape for a window over the panel, and a click outside', () => {
      renderAnswerable([asking(1)], () => Response.json({}));
      const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      prevented.preventDefault();
      act(() => { document.body.dispatchEvent(prevented); });
      expect(panel()).not.toBeNull();
      fireEvent.mouseDown(document.body);
      expect(panel()).toBeNull();
    });

    it('a click on the title opens the subject and closes the panel', () => {
      const first = asking(1);
      renderAnswerable([first], () => Response.json({}));
      fireEvent.click(screen.getByRole('button', { name: /^PAN-1 — Title/ }));
      expect(first.open).toHaveBeenCalledTimes(1);
      expect(panel()).toBeNull();
    });
  });
});
