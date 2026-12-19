/** PAN-6774 (F2): excerptLine cuts plain text first, then applies bold, so a cut never drops a style reset. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const bold = (s: unknown) => `<b>${String(s)}</b>`;
  const chalk = new Proxy(identity, {
    get: (_t, prop) => (prop === 'bold' ? bold : new Proxy(identity, { get: (_t2, p2) => (p2 === 'bold' ? bold : identity) })),
  });
  return { default: chalk };
});

const { formatTranscriptBrief, excerptLine } = await import('../transcript-format.js');
import type { TranscriptSearchHit } from '../transcript-search.js';

function hit(overrides: Partial<TranscriptSearchHit> = {}): TranscriptSearchHit {
  return {
    conversationId: 'conv-flywheel-1',
    sessionId: 'sess-1',
    title: 'Flywheel loop fix',
    projectKey: 'overdeck',
    matchTier: 'text',
    hitCount: 1,
    role: 'assistant',
    lastMatchAt: '2026-12-18T12:00:00.000Z',
    ts: '2026-12-18T12:00:00.000Z',
    archived: false,
    excerpt: 'the ⦇flywheel⦈ keeps the pipeline moving',
    excerptSegments: [],
    parentSessionId: null,
    subagentId: null,
    ...overrides,
  };
}

function countTags(line: string, tag: string): number {
  return (line.match(new RegExp(`<${tag}>`, 'g')) ?? []).length;
}

describe('excerptLine (PAN-6774 F2: plain-text cut, then bold)', () => {
  it('ac1: brief prints balanced <b>/</b> markers and 60 visible characters ending in "…"', () => {
    const withSegments = hit({
      excerptSegments: [
        { text: 'a'.repeat(40), match: false },
        { text: 'b'.repeat(30), match: true },
        { text: ' tail', match: false },
      ],
    });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
    formatTranscriptBrief([withSegments]);
    vi.restoreAllMocks();

    const line = logs[0]!;
    expect(countTags(line, 'b')).toBe(countTags(line, '/b'));
    const tail = line.split('— ')[1]!;
    const visible = tail.replace(/<\/?b>/g, '');
    expect(visible.length).toBe(60);
    expect(visible.endsWith('…')).toBe(true);
  });

  it('ac2: excerptLine(hit) cuts to 160 visible characters with balanced markers', () => {
    const withSegments = hit({
      excerptSegments: [
        { text: 'x'.repeat(150), match: false },
        { text: 'y'.repeat(40), match: true },
      ],
    });
    const line = excerptLine(withSegments);
    expect(countTags(line, 'b')).toBe(countTags(line, '/b'));
    const visible = line.replace(/<\/?b>/g, '');
    expect(visible.length).toBe(160);
    expect(visible.endsWith('…')).toBe(true);
  });

  it('ac3: whitespace collapses across a segment boundary with no ellipsis', () => {
    const withSegments = hit({
      excerptSegments: [
        { text: 'the  ', match: false },
        { text: '  flywheel', match: true },
      ],
    });
    expect(excerptLine(withSegments)).toBe('the <b>flywheel</b>');
  });

  it('ac4: a short excerpt matches exactly, with no ellipsis', () => {
    const withSegments = hit({
      excerptSegments: [
        { text: 'the ', match: false },
        { text: 'flywheel', match: true },
      ],
    });
    expect(excerptLine(withSegments, 60)).toBe('the <b>flywheel</b>');
  });
});
