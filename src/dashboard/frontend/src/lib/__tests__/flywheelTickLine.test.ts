import { describe, expect, it } from 'vitest';

import { flywheelTickNote, stripFlywheelTickLines } from '../flywheelTickLine';

const MARKER = 'flywheel-tick: tick=49 pick=PAN-3964 phase=watch in-flight=PAN-3964 needs-you=none';

describe('stripFlywheelTickLines (PAN-6814)', () => {
  it('drops a marker that is the last line after a blank line', () => {
    expect(stripFlywheelTickLines(`Some prose.\n\n${MARKER}`)).toBe('Some prose.');
  });

  it('drops a marker directly under a paragraph with no blank line', () => {
    expect(stripFlywheelTickLines(`Some prose.\n${MARKER}`)).toBe('Some prose.');
  });

  it('drops a marker mid-message and keeps the prose before and after it', () => {
    expect(stripFlywheelTickLines(`Before.\n${MARKER}\nAfter.`)).toBe('Before.\nAfter.');
  });

  it('leaves a mid-line mention of the marker text unchanged', () => {
    const text = '7. End every message with a `flywheel-tick:` line.';
    expect(stripFlywheelTickLines(text)).toBe(text);
  });

  it('leaves a marker inside a fenced code block unchanged', () => {
    const text = `Prose.\n\`\`\`\n${MARKER}\n\`\`\`\nMore prose.`;
    expect(stripFlywheelTickLines(text)).toBe(text);
  });

  it('leaves a backtick-quoted marker line unchanged', () => {
    const text = `\`${MARKER}\``;
    expect(stripFlywheelTickLines(text)).toBe(text);
  });

  it('returns the same string when there is no marker line', () => {
    const text = 'No marker here at all.';
    expect(stripFlywheelTickLines(text)).toBe(text);
  });
});

describe('flywheelTickNote (PAN-6814)', () => {
  it('returns "tick 49 · watch" for a full marker line', () => {
    expect(flywheelTickNote(MARKER)).toBe('tick 49 · watch');
  });

  it('returns "tick 49" when the phase is missing', () => {
    expect(flywheelTickNote('flywheel-tick: tick=49 pick=none in-flight=none needs-you=none')).toBe('tick 49');
  });

  it('returns "Flywheel tick" when the tick number is missing', () => {
    expect(flywheelTickNote('flywheel-tick: pick=none phase=watch in-flight=none needs-you=none')).toBe('Flywheel tick');
  });

  it('returns null for text with no marker line', () => {
    expect(flywheelTickNote('No marker here at all.')).toBeNull();
  });

  it('is not fooled by a "phase=" mentioned inside the needs-you free text', () => {
    const text = 'flywheel-tick: tick=49 pick=none phase=watch in-flight=none needs-you=rename phase=idle to phase=stopping';
    expect(flywheelTickNote(text)).toBe('tick 49 · watch');
  });

  it('reads the last marker line when a message has more than one', () => {
    const text = `${MARKER}\nSome update.\nflywheel-tick: tick=50 pick=none phase=idle in-flight=none needs-you=none`;
    expect(flywheelTickNote(text)).toBe('tick 50 · idle');
  });
});
