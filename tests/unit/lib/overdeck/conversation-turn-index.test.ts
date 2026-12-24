/** PAN-7159: turn lookup through one index per parse result, with the results of the old per-lookup sort. */
import { describe, expect, it, vi } from 'vitest';

import type { ConversationDiffParseResult } from '../../../../src/lib/overdeck/conversation-diffs.js';
import { messagesInTimeOrder, turnIdAt } from '../../../../src/lib/overdeck/conversation-turn-index.js';

type Messages = ConversationDiffParseResult['messages'];

describe('turnIdAt', () => {
  const messages: Messages = [
    { role: 'user', id: 'u1', createdAt: '2026-11-14T11:00:00Z' },
    { role: 'assistant', id: 'a1', createdAt: '2026-11-14T11:01:00Z' },
    { role: 'user', id: 'u2', createdAt: '2026-11-14T11:10:00Z' },
    { role: 'assistant', id: 'a2', createdAt: '2026-11-14T11:11:00Z' },
    { role: 'assistant', id: 'a3', createdAt: '2026-11-14T11:12:00Z' },
    { role: 'user', id: 'u3', createdAt: '2026-11-14T11:20:00Z' },
    { role: 'assistant', id: 'a4', createdAt: '2026-11-14T11:21:00Z' },
  ];

  it("returns turn two's last assistant id for a time inside turn two", () => {
    expect(turnIdAt(messages, '2026-11-14T11:11:30Z')).toBe('a3');
  });

  it('returns the last candidate in editTurnIds when one is present', () => {
    expect(turnIdAt(messages, '2026-11-14T11:11:30Z', new Set(['a2', 'a4']))).toBe('a2');
  });

  it('returns undefined for a time before any assistant message', () => {
    expect(turnIdAt(messages, '2026-11-14T10:00:00Z')).toBeUndefined();
  });

  /** The function as it was before PAN-7159: it sorted every message for every lookup. */
  function referenceTurnIdAt(all: Messages, at: string, editTurnIds?: ReadonlySet<string>): string | undefined {
    const time = (iso: string) => (Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : 0);
    const sorted = [...all].sort((a, b) => time(a.createdAt) - time(b.createdAt));
    let start = -1;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i]!.role === 'user' && time(sorted[i]!.createdAt) <= time(at)) start = i;
    }
    let end = sorted.length;
    for (let i = start + 1; i < sorted.length; i++) {
      if (sorted[i]!.role === 'user') { end = i; break; }
    }
    const candidates = sorted.slice(start + 1, end).filter((m) => m.role === 'assistant');
    const edited = editTurnIds ? candidates.filter((m) => editTurnIds.has(m.id)) : [];
    return (edited.length > 0 ? edited : candidates).at(-1)?.id;
  }

  it('gives the same turn as sorting for every lookup, on generated conversations', () => {
    // A fixed generator, so a failure repeats. Few distinct times give many ties; some dates are invalid.
    let state = 7159;
    const random = (n: number) => (state = (state * 48_271) % 2_147_483_647) % n;
    const date = () => (random(12) === 0 ? 'not a date' : new Date(Date.UTC(2026, 10, 14) + random(15) * 1000).toISOString());
    const roles = ['user', 'assistant', 'assistant', 'system'] as const;
    for (let round = 0; round < 300; round++) {
      const generated: Messages = Array.from({ length: random(14) }, (_, i) => ({ role: roles[random(4)]!, id: `m${i}`, createdAt: date() }));
      const edits = new Set(generated.filter(() => random(3) === 0).map((m) => m.id));
      for (let i = 0; i < 6; i++) {
        const at = date();
        expect(turnIdAt(generated, at)).toBe(referenceTurnIdAt(generated, at));
        expect(turnIdAt(generated, at, edits)).toBe(referenceTurnIdAt(generated, at, edits));
      }
    }
  });

  it('parses each message date once, then one date per lookup', () => {
    const many: Messages = Array.from({ length: 200 }, (_, i) => ({
      role: i % 4 === 0 ? 'user' : 'assistant', id: `m${i}`, createdAt: new Date(Date.UTC(2026, 10, 14) + i * 1000).toISOString(),
    }));
    const parse = vi.spyOn(Date, 'parse');
    for (let i = 0; i < 50; i++) turnIdAt(many, many[i]!.createdAt);
    messagesInTimeOrder(many);
    const calls = parse.mock.calls.length;
    parse.mockRestore();
    expect(calls).toBe(200 + 50);
  });

  it('indexes a new messages array on its own', () => {
    expect(turnIdAt(messages, '2026-11-14T12:00:00Z')).toBe('a4');
    expect(turnIdAt([...messages, { role: 'assistant', id: 'a5', createdAt: '2026-11-14T11:30:00Z' }], '2026-11-14T12:00:00Z')).toBe('a5');
  });
});
