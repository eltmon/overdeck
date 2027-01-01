import { render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useKeptLines } from './useKeptLines';

const observers: Stub[] = [];
class Stub {
  observed = false;
  constructor(private readonly callback: ResizeObserverCallback) { observers.push(this); }
  observations = 0;
  observe(): void { this.observed = true; this.observations += 1; }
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
  let fonts: EventTarget;
  const fontArrives = () => fonts.dispatchEvent(new Event('loadingdone'));
  beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal('ResizeObserver', Stub);
    fonts = new EventTarget();
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
  });
  afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(document, 'fonts'); });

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

  it('measures a height of two lines again when a web font arrives (PAN-8355)', () => {
    const { line, observer } = shown(300, 37.4);
    fontArrives();
    expect(line.style.minHeight).toBe(''); // The line has its own height for the measure.
    expect(observer.observations).toBe(2);
    observer.resize(300, 37);
    expect(line.style.minHeight).toBe('37px');
  });

  it('keeps the second line when the words fit on one line as the font arrives', () => {
    const { line, observer } = shown(300, 37);
    fontArrives();
    observer.resize(300, 18);
    expect(line.style.minHeight).toBe('37px');
  });

  it('leaves a line of one line as it is when a font arrives', () => {
    const { line, observer } = shown(300, 18);
    fontArrives();
    expect(line.dataset.lines).toBe('one');
    expect(observer.observations).toBe(1);
  });

  it('measures nothing after the hold has ended', () => {
    const { line, observer, say } = shown(300, 37);
    say(false, 'In review');
    say(false, 'Changes requested');
    fontArrives();
    expect(line.style.minHeight).toBe('');
    expect(observer.observations).toBe(1);
  });

  it('never holds a line that is first shown when all is known', () => {
    render(<Line reading={false} words="In review" />);
    expect(observers).toHaveLength(0);
  });
});
