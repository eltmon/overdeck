/** PAN-5852 D-23: which assistant rows offer Fork from this response. */
import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '../../chat-types';
import { forkAnchorsFor } from '../forkAnchors';

const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 12, 0, s)).toISOString();
const messages: ChatMessage[] = [
  { id: 'u1', role: 'user', text: 'q1', createdAt: at(1) },
  { id: 'a1', role: 'assistant', text: 'thinking', createdAt: at(2) },
  { id: 'a1b', role: 'assistant', text: 'answer', createdAt: at(3) },
  { id: 'u2', role: 'user', text: 'q2', createdAt: at(4) },
  { id: 'a2', role: 'assistant', text: 'answer 2', createdAt: at(5) },
];

describe('forkAnchorsFor (PAN-5852 D-23)', () => {
  it('offers only the last assistant row of each finished turn', () => {
    const { anchorIds, lastRowId } = forkAnchorsFor(messages, false, true);
    expect([...anchorIds]).toEqual(['a1b', 'a2']);
    expect(lastRowId).toBe('a2');
  });

  it('excludes the turn in progress while streaming', () => {
    expect([...forkAnchorsFor(messages, true, true).anchorIds]).toEqual(['a1b']);
  });

  it('sends the last server row, skipping optimistic rows', () => {
    const withEcho = [...messages, { id: 'optimistic-9', role: 'user' as const, text: 'q3', createdAt: at(6) }];
    expect(forkAnchorsFor(withEcho, false, true).lastRowId).toBe('a2');
  });

  it('offers nothing when disabled', () => {
    expect(forkAnchorsFor(messages, false, false).anchorIds.size).toBe(0);
  });

  it('answers from memory for a list that did not change, and again when it or the turn changed (PAN-7204)', () => {
    const first = forkAnchorsFor(messages, false, true);
    expect(forkAnchorsFor(messages, false, true)).toBe(first);
    expect([...forkAnchorsFor(messages, true, true).anchorIds]).not.toEqual([...first.anchorIds]);
    expect(forkAnchorsFor([...messages], false, true)).not.toBe(first);
    expect(forkAnchorsFor([...messages], false, true)).toEqual(first);
  });
});
