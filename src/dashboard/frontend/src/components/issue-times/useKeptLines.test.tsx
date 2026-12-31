import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKeptLines } from './useKeptLines';

const observers: Stub[] = [];
class Stub {
  observed = false;
  constructor(private readonly callback: ResizeObserverCallback) { observers.push(this); }
  observe(): void { this.observed = true; }
  unobserve(): void {}
  disconnect(): void { this.observed = false; }
  resize(width: number, height: number): void {
    if (this.observed) this.callback([{ contentRect: { width, height } } as ResizeObserverEntry], this);
  }
}

function Line({ reading, words }: { reading: boolean; words: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useKeptLines(ref, reading, words);
  return <span ref={ref} data-testid="line">{words}</span>;
}

/** A line that is mounted while data is read, with its first size. */
function shown(width: number, height: number) {
  const view = render(<Line reading words="In review" />);
  observers[0]!.resize(width, height);
  const line = view.getByTestId('line');
  return {
    line,
    observer: observers[0]!,
    say: (reading: boolean, words: string) => view.rerender(<Line reading={reading} words={words} />),
  };
}

describe('useKeptLines (PAN-8276)', () => {
  beforeEach(() => { observers.length = 0; vi.stubGlobal('ResizeObserver', Stub); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('holds a line that is first shown with one line to one line', () => {
    const { line } = shown(300, 18);
    expect(line.dataset.lines).toBe('one');
    expect(line.style.minHeight).toBe('');
  });

  it('keeps the height of a line that is first shown with two lines', () => {
    const { line } = shown(300, 37);
    expect(line.dataset.lines).toBeUndefined();
    expect(line.style.minHeight).toBe('37px');
  });

  it('waits for a width: a hidden list has none', () => {
    const { line, observer } = shown(0, 0);
    expect(line.dataset.lines).toBeUndefined();
    observer.resize(300, 18);
    expect(line.dataset.lines).toBe('one');
  });

  it('holds through a width change as small as a scrollbar, and ends at a larger one', () => {
    const { line, observer } = shown(300, 18);
    observer.resize(285, 18);
    expect(line.dataset.lines).toBe('one');
    observer.resize(340, 18);
    expect(line.dataset.lines).toBeUndefined();
    expect(observer.observed).toBe(false);
  });

  it('keeps the hold when the reading ends, and ends it at the next words', () => {
    const { line, say } = shown(300, 37);
    say(false, 'Waiting: Fix the search');
    expect(line.style.minHeight).toBe('37px');
    say(false, 'Waiting: Fix the search'); // A minute later the words are the same.
    expect(line.style.minHeight).toBe('37px');
    say(false, 'Changes requested');
    expect(line.style.minHeight).toBe('');
  });

  it('keeps the hold while words change during the reading', () => {
    const { line, say } = shown(300, 18);
    say(true, 'Waiting: Fix the search');
    say(true, 'Building');
    expect(line.dataset.lines).toBe('one');
  });

  it('never holds a line that is first shown when all is known', () => {
    render(<Line reading={false} words="In review" />);
    expect(observers).toHaveLength(0);
  });
});
