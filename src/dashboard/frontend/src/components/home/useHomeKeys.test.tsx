/** PAN-8037 (WI-2) — Home with the keyboard. */
import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_READ_MODEL_STATE } from '@overdeck/contracts';
import { useAskUserQuestionUiStore } from '../../lib/askUserQuestionUiStore';
import { useAnswerDrafts } from '../../lib/needsYou/answerDrafts';
import { resetFlywheelAnswers } from '../../lib/needsYou/flywheelAnswers';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { installShortcutListener, resetShortcutsForTests } from '../../lib/shortcuts/registry';
import { useDashboardStore, type PendingInputSubject } from '../../lib/store';
import { DialogProvider } from '../DialogProvider';
import { NeedsYouRow } from './sheet/NeedsYouRow';
import { useHomeKeys } from './useHomeKeys';
import { useTypeToFocus } from './useTypeToFocus';

vi.mock('../../lib/wsTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/wsTransport')>()),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));

const pressed = vi.fn<(what: string) => void>();
const typedOnPage = vi.fn<(char: string) => void>();

/** A row with an answer: `stays` keeps it on the page after the answer, as a Flywheel request does. */
function Row({ id, stays = false, onAnswered }: { id: string; stays?: boolean; onAnswered: (id: string) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sent, setSent] = useState(false);
  const send = () => {
    pressed(`send ${id} ${text || picked}`);
    if (stays) setSent(true);
    else onAnswered(id);
  };
  return (
    <div data-key-row={id} data-testid={id}>
      <button type="button" data-key="open" onClick={() => pressed(`open ${id}`)}>{id}</button>
      <div data-key-block="" data-answered={sent ? '' : undefined}>
        {['Left', 'Right'].map((label) => (
          <button key={label} type="button" data-key="pick" disabled={sent} onClick={() => { setPicked(label); pressed(`pick ${id} ${label}`); }}>{label}</button>
        ))}
        <button type="button" data-key="approve" disabled={sent} onClick={() => { pressed(`approve ${id}`); if (stays) setSent(true); else onAnswered(id); }}>Approve</button>
        <input aria-label={`Reply ${id}`} data-key="reply" disabled={sent} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') send(); }} />
        <button type="button" data-key="send" disabled={sent || !(picked || text)} onClick={send}>Send</button>
      </div>
      <button type="button" data-key="start" onClick={() => pressed(`start ${id}`)}>Start work</button>
    </div>
  );
}

let removeRow: (id: string) => void = () => {};

function Page({ stays = false, dialog = false }: { stays?: boolean; dialog?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = useHomeKeys(ref);
  const [gone, setGone] = useState<string[]>([]);
  useTypeToFocus((char) => { typedOnPage(char); return true; });
  removeRow = (id) => setGone((before) => [...before, id]);
  const row = (id: string) => (gone.includes(id) ? null : <Row key={id} id={id} stays={stays} onAnswered={removeRow} />);
  return (
    <div ref={ref} onKeyDown={onKeyDown}>
      <div data-testid="box" contentEditable suppressContentEditableWarning tabIndex={0} />
      <button type="button">Elsewhere</button>
      <section id="home-needs">{row('a')}{row('b')}{row('c')}</section>
      <section id="home-ready">{row('d')}</section>
      {dialog ? <div role="dialog"><button type="button">In the dialog</button></div> : null}
    </div>
  );
}

const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
const selected = () => {
  const rows = document.querySelectorAll<HTMLElement>('[data-selected]');
  expect(rows.length).toBeLessThan(2);
  return rows[0]?.dataset.keyRow ?? null;
};
const row = (id: string) => screen.getByTestId(id);
/** The observer runs in a microtask, before the next key. */
const settled = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  installShortcutListener();
  useDashboardStore.setState({ ...INITIAL_READ_MODEL_STATE, drawer: { issueId: null, tab: 'overview' } } as never);
});

afterEach(() => {
  cleanup();
  resetShortcutsForTests();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('useHomeKeys', () => {
  it('↓ ↑ J K move the selection and the focus, over the sections, also while held', () => {
    render(<Page />);
    press('ArrowDown');
    expect(selected()).toBe('a');
    expect(row('a')).toHaveFocus();
    press('j');
    press('ArrowDown', { repeat: true });
    press('ArrowDown', { repeat: true });
    expect(selected()).toBe('d');
    press('ArrowDown');
    expect(selected()).toBe('d');
    press('k');
    press('ArrowUp');
    expect(selected()).toBe('b');
    expect(row('b')).toHaveFocus();
    expect(typedOnPage).not.toHaveBeenCalled();
  });

  it('a letter is typed while no row is selected, and ↓ leaves the empty message box only', () => {
    render(<Page />);
    press('j');
    press('s');
    expect(typedOnPage.mock.calls.flat()).toEqual(['j', 's']);
    expect(pressed).not.toHaveBeenCalled();
    const box = screen.getByTestId('box');
    box.focus();
    box.textContent = 'a draft';
    press('ArrowDown');
    expect(selected()).toBeNull();
    box.textContent = '';
    press('ArrowDown');
    expect(selected()).toBe('a');
  });

  it('Escape goes from the field to the row, then off the row, and out of the message box', () => {
    render(<Page />);
    press('ArrowDown');
    press('r');
    expect(screen.getByLabelText('Reply a')).toHaveFocus();
    press('Escape');
    expect(row('a')).toHaveFocus();
    press('Escape');
    expect(selected()).toBeNull();
    expect(document.body).toHaveFocus();
    const box = screen.getByTestId('box');
    box.focus();
    press('Escape');
    expect(box).not.toHaveFocus();
  });

  it('S starts, A approves, a digit picks and Enter sends or opens', async () => {
    render(<Page />);
    press('ArrowDown');
    press('s');
    press('Enter');
    press('2');
    expect(row('a')).toHaveFocus();
    press('Enter');
    await settled();
    expect(pressed.mock.calls.flat()).toEqual(['start a', 'open a', 'pick a Right', 'send a Right']);
    expect(selected()).toBe('b');
    expect(row('b')).toHaveFocus();
    press('a');
    await settled();
    expect(pressed).toHaveBeenLastCalledWith('approve b');
    expect(selected()).toBe('c');
  });

  it('a held key does nothing again, also not on the next row or in the message box', async () => {
    render(<Page />);
    press('ArrowDown');
    for (const key of ['s', 'a']) press(key, { repeat: true });
    expect(pressed).not.toHaveBeenCalled();
    press('a');
    await settled();
    press('a', { repeat: true });
    press('Enter', { repeat: true });
    expect(pressed.mock.calls.flat()).toEqual(['approve a']);
    act(() => { removeRow('c'); });
    press('a');
    await settled();
    expect(selected()).toBeNull();
    press('a', { repeat: true });
    expect(typedOnPage).not.toHaveBeenCalled();
  });

  it('after the last row of a section the one before it is next, and then none', async () => {
    render(<Page />);
    for (let i = 0; i < 3; i += 1) press('ArrowDown');
    expect(selected()).toBe('c');
    for (const next of ['b', 'a', null]) {
      press('a');
      await settled();
      expect(selected()).toBe(next);
    }
  });

  it('goes on from an answered row that stays, skips it later, and lets the arrows visit it', async () => {
    render(<Page stays />);
    press('ArrowDown');
    press('ArrowDown');
    press('r');
    fireEvent.change(screen.getByLabelText('Reply b'), { target: { value: 'Yes' } });
    press('Enter');
    await settled();
    expect(pressed).toHaveBeenLastCalledWith('send b Yes');
    expect(selected()).toBe('c');
    press('ArrowUp');
    expect(selected()).toBe('b');
    act(() => { removeRow('d'); });
    await settled();
    expect(selected()).toBe('b');
    press('ArrowUp');
    press('a');
    await settled();
    expect(selected()).toBe('c');
  });

  it('a row that keeps another question stays selected and gets the focus back', async () => {
    render(<Page />);
    press('ArrowDown');
    // The button of a menu had the focus and went away with it.
    const extra = document.createElement('button');
    row('a').append(extra);
    extra.focus();
    extra.remove();
    await settled();
    expect(selected()).toBe('a');
    expect(row('a')).toHaveFocus();
  });

  it('a question that goes while a reply is being written selects nothing: the next letters press no key', async () => {
    render(<Page />);
    press('ArrowDown');
    press('r');
    press('x');
    act(() => { removeRow('a'); });
    await settled();
    expect(selected()).toBeNull();
    press('a');
    expect(pressed).not.toHaveBeenCalled();
  });

  describe('while the page holds its rows (PAN-8285)', () => {
    /** Three places of "Needs you" and one of "Ready"; `moved` have a row without an answer there, `blank` have none. */
    function Held({ moved = [], blank = [] }: { moved?: string[]; blank?: string[] }) {
      const ref = useRef<HTMLDivElement>(null);
      const onKeyDown = useHomeKeys(ref);
      const place = (id: string) => (
        <div key={id} data-place={id}>
          {blank.includes(id) ? null : moved.includes(id)
            ? <div key="moved" data-key-row={`moved:${id}`} data-answered=""><button type="button" data-key="open" onClick={() => pressed(`open moved ${id}`)}>{id}</button></div>
            : <Row key="own" id={id} onAnswered={() => {}} />}
        </div>
      );
      return (
        <div ref={ref} onKeyDown={onKeyDown}>
          <section id="home-needs">{['a', 'b', 'c'].map(place)}</section>
          <section id="home-ready">{['d', 'e'].map(place)}</section>
        </div>
      );
    }

    it.each(['moved', 'blank'])('goes on from an answered row whose place stays, %s', async (how) => {
      const view = render(<Held />);
      press('ArrowDown');
      press('a');
      expect(pressed).toHaveBeenLastCalledWith('approve a');
      view.rerender(<Held {...{ [how]: ['a'] }} />);
      await settled();
      expect(selected()).toBe('b');
      expect(row('b')).toHaveFocus();
    });

    it('stays at the place when the question of the row becomes known, and A answers that one', async () => {
      const view = render(<Held moved={['b']} />);
      press('ArrowDown');
      press('ArrowDown');
      expect(selected()).toBe('moved:b');
      for (const key of ['a', 'r', 's', '1']) press(key);
      expect(pressed).not.toHaveBeenCalled();
      view.rerender(<Held />);
      await settled();
      expect(selected()).toBe('b');
      press('a');
      expect(pressed.mock.calls).toEqual([['approve b']]);
    });

    it('stays at the place of an issue that has left its group, so that S starts no other one', async () => {
      const view = render(<Held />);
      for (let i = 0; i < 4; i += 1) press('ArrowDown');
      expect(selected()).toBe('d');
      view.rerender(<Held moved={['d']} />);
      await settled();
      expect(selected()).toBe('moved:d');
      press('s');
      expect(pressed).not.toHaveBeenCalled();
      expect(typedOnPage).not.toHaveBeenCalled();
      press('Enter');
      expect(pressed).toHaveBeenLastCalledWith('open moved d');
    });

    it('goes on from a row that was started here', async () => {
      const view = render(<Held />);
      for (let i = 0; i < 4; i += 1) press('ArrowDown');
      press('s');
      expect(pressed).toHaveBeenLastCalledWith('start d');
      view.rerender(<Held moved={['d']} />);
      await settled();
      expect(selected()).toBe('e');
    });
  });

  it('a click never selects, and ends the selection', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(row('a'));
    expect(selected()).toBeNull();
    press('ArrowDown');
    expect(selected()).toBe('a');
    await user.click(row('b'));
    expect(selected()).toBeNull();
    press('s');
    press('a');
    expect(pressed).not.toHaveBeenCalled();
  });

  it('a Tab into a row selects it, and the focus elsewhere ends the selection', async () => {
    const user = userEvent.setup();
    render(<Page />);
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    await user.tab();
    expect(selected()).toBe('a');
    expect(screen.getByRole('button', { name: 'a' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(selected()).toBeNull();
  });

  it('Enter leaves a focused button alone', async () => {
    const user = userEvent.setup();
    render(<Page />);
    press('ArrowDown');
    await user.tab();
    await user.tab();
    expect(screen.getAllByRole('button', { name: 'Left' })[0]).toHaveFocus();
    expect(press('Enter')).toBe(true);
    expect(pressed).not.toHaveBeenCalled();
  });

  it('does nothing under a dialog, keeps the row, and gives it the focus when the dialog goes', async () => {
    const { rerender } = render(<Page />);
    press('ArrowDown');
    rerender(<Page dialog />);
    screen.getByRole('button', { name: 'In the dialog' }).focus();
    expect(selected()).toBe('a');
    for (const key of ['ArrowDown', 's', 'a', '1']) press(key);
    expect(pressed).not.toHaveBeenCalled();
    act(() => { removeRow('a'); });
    await settled();
    expect(selected()).toBe('b');
    expect(screen.getByRole('button', { name: 'In the dialog' })).toHaveFocus();
    rerender(<Page />);
    await settled();
    expect(row('b')).toHaveFocus();
  });

  it('takes no key after it is gone', () => {
    const { unmount } = render(<Page />);
    unmount();
    expect(press('ArrowDown')).toBe(true);
  });
});

describe('the real rows of Home', () => {
  const ask = (id: string): NeedsYouItem => {
    const subject: PendingInputSubject = {
      agentId: `conv-${id}`, source: 'conversation', kinds: ['askUserQuestion'], permissionRequestIds: [], since: '',
      pendingAskUserQuestion: { toolUseId: `tool-${id}`, askedAt: '', questions: [{ question: `${id}?`, options: [{ label: 'Left' }, { label: 'Right' }] }] },
    };
    return { key: `conversation:${id}`, kind: 'pending-input', title: `Ask ${id}`, ask: '', open: vi.fn(), subject, subjects: [subject] };
  };
  const flywheel = (id: string): NeedsYouItem => ({
    key: `flywheel:${id}`, kind: 'flywheel', title: `Request ${id}`, ask: '', open: vi.fn(),
    flywheel: { key: id, text: `${id}?`, label: `${id}?`, context: `${id}?`, firstRaisedTick: 1, firstRaisedAt: '2026-12-30T10:00:00.000Z' },
  });

  function Needs({ items }: { items: NeedsYouItem[] }) {
    const ref = useRef<HTMLDivElement>(null);
    const onKeyDown = useHomeKeys(ref);
    const answered = useAskUserQuestionUiStore((s) => s.answeredToolUseIds);
    return (
      <div ref={ref} onKeyDown={onKeyDown}>
        <section id="home-needs">
          {items.filter((item) => !answered.has(item.subject?.pendingAskUserQuestion?.toolUseId ?? '')).map((item) => (
            <NeedsYouRow key={item.key} card={{ item, derivation: undefined, card: 'item', title: item.title }} onOpenIssue={vi.fn()} />
          ))}
        </section>
      </div>
    );
  }
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ success: true, deliveryOk: true }));
  const posts = (end: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(end));
  const show = (items: NeedsYouItem[]) => render(
    <QueryClientProvider client={new QueryClient()}><DialogProvider><Needs items={items} /></DialogProvider></QueryClientProvider>,
  );

  beforeEach(() => {
    resetFlywheelAnswers();
    useAskUserQuestionUiStore.setState({ answeredToolUseIds: new Set() });
    useAnswerDrafts.setState({ questions: {}, plans: {} });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('a digit and Enter answer a question once, and the next row has the focus', async () => {
    show([ask('a'), ask('b')]);
    press('ArrowDown');
    press('2');
    press('Enter');
    press('Enter', { repeat: true });
    await settled();
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => String(init?.body).includes('Right'))).toBe(true));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(selected()).toBe('conversation:b');
    expect(document.activeElement).toHaveAttribute('data-key-row', 'conversation:b');
  });

  it('R, a text and Enter answer the Flywheel; its row stays and the next one is selected', async () => {
    show([flywheel('one'), flywheel('two')]);
    press('ArrowDown');
    press('r');
    fireEvent.change(document.activeElement!, { target: { value: 'Overdeck' } });
    press('Enter');
    await settled();
    expect(selected()).toBe('flywheel:two');
    expect(await screen.findByRole('status')).toHaveTextContent('Sent, the Flywheel answers in its next look');
    expect(posts('/message')).toHaveLength(1);
    expect(selected()).toBe('flywheel:two');
  });
});
