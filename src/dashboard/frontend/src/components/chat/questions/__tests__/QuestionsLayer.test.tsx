/** PAN-7670 WI-5: the jump from the list, the heading of a part, and the line at the top. */
import { act, fireEvent, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessagesTimelineRow } from '../../MessagesTimeline.logic';
import { createVisibleRange } from '../../messageBars/visibleRange';
import { useTimelineJump } from '../../messagesTimeline/useTimelineJump';
import { useQuestionsJump } from '../ConversationQuestions';
import { QuestionsButton } from '../QuestionsButton';
import { QuestionsLayer } from '../QuestionsLayer';
import { keyOf, message, renderQuestions } from './questionsFixture';

const visibleRange = createVisibleRange();
const land = vi.fn();
const loadOlderUntil = vi.fn();
const root = document.createElement('div');
const revealCancelRef: { current: (() => void) | null } = { current: null };
const scrolls: string[] = [];
let loaded: string[];
let hasOlder: boolean;
let showLoaded: (ids: string[]) => void;

/** Stands for the timeline: the same jump, with the rows of `loaded`. */
function Timeline() {
  const jump = useQuestionsJump();
  const [ids, setIds] = useState(loaded);
  useEffect(() => { showLoaded = setIds; }, []);
  const rows = ids.map((id) => {
    const own = message(id, Number(id.slice(1)), id.startsWith('a') ? 'assistant' : 'user');
    return { kind: 'message', id, createdAt: own.createdAt, message: own } as MessagesTimelineRow;
  });
  useTimelineJump({ request: jump?.request ?? null, settle: (nonce, state) => jump?.settle(nonce, state), rows, hasOlder, loadOlderUntil, land });
  return <><QuestionsButton /><QuestionsLayer scrollRef={{ current: root }} revealCancelRef={revealCancelRef} visibleRange={visibleRange} /></>;
}

const list = () => screen.queryByRole('dialog', { name: 'My questions' });
const line = () => screen.queryByText('Answer to:')?.parentElement?.textContent ?? null;
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); };

async function openList() {
  const view = await renderQuestions(<Timeline />);
  click(/^My questions/);
  return view;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  land.mockClear();
  loadOlderUntil.mockReset().mockResolvedValue(false);
  scrolls.length = 0;
  loaded = ['q1', 'a2', 'q10', 'a12', 'q30', 'a31', 'a44', 'q50'];
  hasOlder = false;
  visibleRange.set(null);
  // A row that is not in the document is not scrolled to again.
  document.body.append(root);
  root.innerHTML = `
    <div data-search-row-id="a12">Yes</div>
    <div data-search-row-id="a31"><h2 data-name="garage">1. Garage</h2><p><strong data-name="roof">2. Roof:</strong> prices</p></div>`;
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    element.getBoundingClientRect = () => {
      scrolls.push(element.dataset.name ?? element.dataset.searchRowId ?? element.tagName);
      return new DOMRect(0, 0, 1, 1);
    };
  }
});
afterEach(() => {
  root.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a click on a row', () => {
  it('closes the list, lands on the answer, and says at the top what it answers', async () => {
    await openList();
    click(/Is the network fine/);
    expect(land).toHaveBeenCalledWith(3, 'a12');
    expect(list()).toBeNull();
    expect(line()).toBe('Answer to: Is the network fine?');
    await wait(300);
    expect(new Set(scrolls)).toEqual(new Set(['a12']));
  });

  it.each([
    ['a part goes to its heading', /Garage/, 'Garage', 'garage'],
    ['a part with a bold line', /Roof/, 'Roof', 'roof'],
    ['the message of several parts goes to the start', /^Paint the garage/, 'Paint the garage, and what does the roof cost?', 'a31'],
  ])('%s', async (_name, name, answerTo, target) => {
    await openList();
    click(name);
    expect(land).toHaveBeenCalledWith(5, 'a31');
    expect(line()).toBe(`Answer to: ${answerTo}`);
    await wait(300);
    expect(new Set(scrolls)).toEqual(new Set([target]));
  });

  it('stays at the start of the answer when the heading is not there', async () => {
    root.querySelector('h2')!.textContent = 'Another name';
    await openList();
    click(/Garage/);
    await wait(300);
    expect(new Set(scrolls)).toEqual(new Set(['a31']));
  });

  it('moves the timeline again when the rows above were measured', async () => {
    await openList();
    click(/Garage/);
    await wait(50);
    scrolls.length = 0;
    await wait(300);
    expect(scrolls).toEqual(['garage']);
  });

  it.each([
    ['a wheel', () => root.dispatchEvent(new Event('wheel'))],
    ['a finger', () => root.dispatchEvent(new Event('touchmove'))],
    ['the scrollbar', () => root.dispatchEvent(new Event('pointerdown'))],
    ['a key', () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }))],
    ['a jump of the timeline', () => revealCancelRef.current?.()],
  ])('does not move the timeline again after %s', async (_name, scroll) => {
    await openList();
    click(/Garage/);
    await wait(50);
    expect(scrolls).not.toEqual([]);
    scrolls.length = 0;
    scroll();
    await wait(300);
    expect(scrolls).toEqual([]);
  });

  it('goes to the later answer, to the text that asks, and to a message without an answer', async () => {
    await openList();
    click(/^Probably answered/);
    expect(land).toHaveBeenLastCalledWith(6, 'a44');
    click(/^My questions/);
    click(/^Waits for you/);
    expect(land).toHaveBeenLastCalledWith(1, 'a2');
    click(/^My questions/);
    click(/^Waits for me/);
    click(/Why is the disk slow/);
    expect(land).toHaveBeenLastCalledWith(1, 'a2');
    click(/^My questions/);
    click(/Are you there/);
    expect(land).toHaveBeenLastCalledWith(7, 'q50');
    expect(line()).toBeNull();
  });

  it('loads older messages first, and the list stays until they are there', async () => {
    loaded = ['q50'];
    hasOlder = true;
    let finish!: (found: boolean) => void;
    loadOlderUntil.mockReturnValue(new Promise<boolean>((resolve) => { finish = resolve; }));
    await openList();
    click(/Is the network fine/);
    expect(loadOlderUntil).toHaveBeenCalledWith({ messageId: 'a12', key: keyOf('a12', 12), isPlace: false });
    expect(list()).toHaveTextContent('Loading earlier messages…');
    act(() => { finish(true); showLoaded(['q10', 'a12', 'q50']); });
    expect(land).toHaveBeenCalledWith(1, 'a12');
    expect(list()).toBeNull();
  });

  it('says so in the list when the answer is gone, until the list is opened again', async () => {
    loaded = ['q10', 'q50'];
    await openList();
    click(/Is the network fine/);
    expect(land).not.toHaveBeenCalled();
    expect(list()).toHaveTextContent('This answer is no longer in the conversation');
    expect(line()).toBeNull();
    click(/^My questions/);
    click(/^My questions/);
    expect(list()).not.toHaveTextContent('no longer');
  });
});

describe('the line', () => {
  const show = (first: number, last: number) => act(() => visibleRange.set({ first: keyOf(`a${first}`, first), last: keyOf(`a${last}`, last) }));

  it('goes when the answer leaves the screen, not while the timeline still lands', async () => {
    await openList();
    click(/Is the network fine/);
    show(40, 44);
    await wait(400);
    expect(line()).not.toBeNull();
    show(10, 30);
    await wait(100);
    show(12, 44);
    expect(line()).not.toBeNull();
    show(30, 44);
    expect(line()).toBeNull();
  });

  it('goes with its button, and a new jump replaces it', async () => {
    await openList();
    click(/Is the network fine/);
    click(/^My questions/);
    click(/Garage/);
    expect(line()).toBe('Answer to: Garage');
    click(/^Hide this line/);
    expect(line()).toBeNull();
  });
});
