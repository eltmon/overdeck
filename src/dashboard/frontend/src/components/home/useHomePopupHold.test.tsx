/** PAN-8037 — Home keeps the windows closed for the questions that it shows, also for one without a card yet. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useLoopPopupHold } from '../../lib/loop/loopPopupHold';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { LIST_LAG_MS, useHomePopupHold } from './useHomePopupHold';

const AT = '2026-12-31T09:00:00.000Z';
const item = (agentId: string, asks: object): NeedsYouItem => ({
  key: agentId, title: agentId,
  subjects: [{ agentId, source: 'agent', kinds: [], permissionRequestIds: [], ...asks }],
} as unknown as NeedsYouItem);
const ITEMS = [
  item('question', { pendingAskUserQuestion: { toolUseId: 'q', askedAt: AT, questions: [{ question: 'Which?', options: [] }] } }),
  item('plan', { pendingProposedPlan: { toolUseId: 'p', askedAt: AT, plan: 'Do it.' } }),
  item('permission', { permissionRequestIds: ['r'] }),
  // Nothing here answers these two: the prompt is in a terminal, and one card cannot answer two requests.
  item('terminal', { permissionView: { kind: 'terminal' } }),
  item('two', { permissionRequestIds: ['r1', 'r2'] }),
];
const NOTHING = { items: [], known: [], reading: false, onAsked: () => {} };
const held = () => Object.keys(useLoopPopupHold.getState().held).sort();

afterEach(() => { cleanup(); vi.useRealTimers(); document.body.replaceChildren(); });

describe('useHomePopupHold', () => {
  it('holds the question, the plan and the permission that Home answers, until Home is gone', () => {
    const { unmount } = renderHook(() => useHomePopupHold({ ...NOTHING, items: ITEMS }));
    expect(held()).toEqual(['permission', 'plan', 'question']);
    expect(useLoopPopupHold.getState().all).toBe(false);
    unmount();
    expect(held()).toEqual([]);
  });

  it('holds all of them only while Home reads', () => {
    const { rerender, unmount } = renderHook(({ reading }) => useHomePopupHold({ ...NOTHING, reading }), { initialProps: { reading: true } });
    expect(useLoopPopupHold.getState().all).toBe(true);
    rerender({ reading: false });
    expect(useLoopPopupHold.getState().all).toBe(false);
    rerender({ reading: true });
    unmount();
    expect(useLoopPopupHold.getState().all).toBe(false);
  });

  it('holds what the page knows before the list has it, and opens its window when the list never does', () => {
    vi.useFakeTimers();
    const known = ITEMS.flatMap(({ subjects }) => subjects!);
    const { rerender, unmount } = renderHook((props: Partial<Parameters<typeof useHomePopupHold>[0]>) => useHomePopupHold({ ...NOTHING, known, ...props }), { initialProps: {} });
    expect(held()).toEqual(['permission', 'plan', 'question']);
    vi.advanceTimersByTime(LIST_LAG_MS - 1);
    rerender({ items: [ITEMS[0]!] });
    vi.advanceTimersByTime(1);
    expect(held()).toEqual(['question']);
    // The next request of the same agent is a new one.
    rerender({ known: [{ ...known[2]!, permissionRequestIds: ['r-next'] }] });
    expect(held()).toEqual(['permission']);
    unmount();
    expect(held()).toEqual([]);
  });

  it('shows the rows when the person asks for a question without a card, and moves none for a drawn card', () => {
    const onAsked = vi.fn();
    renderHook(() => useHomePopupHold({ ...NOTHING, items: ITEMS, onAsked }));
    const card = document.createElement('div');
    card.dataset.subjectId = 'question';
    document.body.append(card);
    act(() => useAskUserQuestionUiStore.getState().requestReopen('question'));
    expect(onAsked).not.toHaveBeenCalled();
    act(() => useAskUserQuestionUiStore.getState().requestReopen('permission'));
    expect(onAsked).toHaveBeenCalledOnce();
  });
});
