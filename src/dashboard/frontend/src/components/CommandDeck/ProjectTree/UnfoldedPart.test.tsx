import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnfoldedPart } from './UnfoldedPart';

interface Given { reading?: boolean; agents?: number; conversations?: number }
const part = ({ reading = false, agents = 0, conversations = 0 }: Given) => (
  <UnfoldedPart issueId="PAN-1" reading={reading} agents={agents} conversations={conversations}>
    <span data-testid="rows">rows</span>
  </UnfoldedPart>
);
const KEY = 'mc-feature-room:PAN-1';
const READING = 'Reading agents and conversations';
const EMPTY = 'No agents or conversations yet.';
const room = () => screen.queryByTestId('feature-room')?.firstElementChild?.children.length ?? 0;

describe('the unfolded part of an issue row (PAN-8276)', () => {
  afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

  it('says that it reads while nothing is known', () => {
    render(part({ reading: true }));
    expect(screen.getByText(READING)).toBeInTheDocument();
    expect(screen.queryByTestId('rows')).toBeNull();
    expect(room()).toBe(0);
  });

  it('shows the known agents at once when they have room, before the conversations are read', () => {
    localStorage.setItem(KEY, '3,1');
    const view = render(part({ reading: true, agents: 3 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    expect(screen.queryByText(READING)).toBeNull();
    view.rerender(part({ agents: 3, conversations: 1 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
  });

  it('names the known agents in one line that has no room, and adds the conversations when they are read', () => {
    const view = render(part({ reading: true, agents: 3 }));
    expect(screen.getByTestId('feature-late')).toHaveTextContent('3 agents');
    view.rerender(part({ agents: 3, conversations: 1 }));
    expect(screen.getByTestId('feature-late')).toHaveTextContent('3 agents and 1 conversation');
  });

  it('turns the rows into the line when more arrives than the room holds', () => {
    localStorage.setItem(KEY, '3,0');
    const view = render(part({ reading: true, agents: 3 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    view.rerender(part({ agents: 3, conversations: 1 }));
    expect(screen.getByTestId('feature-late')).toHaveTextContent('3 agents and 1 conversation');
    expect(room()).toBe(3);
  });

  it('stays open after a press while the conversations are still read', () => {
    const view = render(part({ reading: true, agents: 1 }));
    fireEvent.click(screen.getByTestId('feature-late'));
    view.rerender(part({ agents: 1, conversations: 1 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    expect(screen.queryByTestId('feature-late')).toBeNull();
  });

  it.each([['the keyboard', 0, true], ['the pointer', 1, false]] as const)('after a press with %s the first row has the focus: %#', (_with, detail, focused) => {
    render(<UnfoldedPart issueId="PAN-1" reading agents={1} conversations={0}><button type="button">first agent</button></UnfoldedPart>);
    fireEvent.click(screen.getByTestId('feature-late'), { detail });
    expect(document.activeElement === screen.getByRole('button', { name: 'first agent' })).toBe(focused);
  });

  it('keeps the room it had before, and fills it in one step', () => {
    localStorage.setItem(KEY, '3,1');
    const view = render(part({ reading: true }));
    expect(room()).toBe(4);
    view.rerender(part({ agents: 3, conversations: 1 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    expect(screen.queryByTestId('feature-late')).toBeNull();
    expect(room()).toBe(4); // Until the row is folded.
  });

  it('keeps the room when fewer arrive, and says when none does', () => {
    localStorage.setItem(KEY, '2,0');
    const view = render(part({ reading: true }));
    view.rerender(part({}));
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
    expect(room()).toBe(2);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it.each([
    [{ agents: 1 }, '1 agent'],
    [{ agents: 4 }, '4 agents'],
    [{ conversations: 1 }, '1 conversation'],
    [{ agents: 4, conversations: 1 }, '4 agents and 1 conversation'],
    [{ conversations: 2 }, '2 conversations'],
  ])('names in one line what has no room: %o', (counts, words) => {
    const view = render(part({ reading: true }));
    view.rerender(part(counts));
    const line = screen.getByTestId('feature-late');
    expect(line).toHaveTextContent(words);
    expect(line).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('rows')).toBeNull();
  });

  it('shows them all after a press, and gives up the old room', () => {
    localStorage.setItem(KEY, '1,0');
    const view = render(part({ reading: true }));
    view.rerender(part({ agents: 4 }));
    expect(room()).toBe(1);
    expect(localStorage.getItem(KEY)).toBe('4,0'); // Remembered without the press.
    fireEvent.click(screen.getByTestId('feature-late'));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    expect(room()).toBe(0);
  });

  it('shows at once what is known when it is mounted, and remembers it', () => {
    render(part({ agents: 2, conversations: 1 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    expect(room()).toBe(0);
    expect(localStorage.getItem(KEY)).toBe('2,1');
  });

  it('stays open when one more agent starts later', () => {
    const view = render(part({ reading: true }));
    view.rerender(part({}));
    view.rerender(part({ agents: 1 }));
    expect(screen.getByTestId('rows')).toBeInTheDocument();
    expect(screen.queryByTestId('feature-late')).toBeNull();
  });

  it('says that it reads again when the server starts anew and there is nothing to show', () => {
    const view = render(part({}));
    expect(screen.getByText(EMPTY)).toBeInTheDocument();
    view.rerender(part({ reading: true }));
    expect(screen.getByText(READING)).toBeInTheDocument();
  });

  it('takes a broken value, or no storage, as nothing remembered', () => {
    localStorage.setItem(KEY, 'many');
    render(part({ reading: true }));
    expect(room()).toBe(0);
    cleanup();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const view = render(part({ reading: true }));
    view.rerender(part({ agents: 1 }));
    expect(screen.getByTestId('feature-late')).toHaveTextContent('1 agent');
  });
});
