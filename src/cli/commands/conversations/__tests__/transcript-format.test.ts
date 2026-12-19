/** PAN-3771: transcript table/brief/ids formatters and the semantic-leg note. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const chalk = new Proxy(identity, {
    get: () => new Proxy(identity, { get: () => identity }),
  });
  return { default: chalk };
});

const { formatTranscriptTable, formatTranscriptBrief, formatTranscriptIds, excerptLine, semanticNote } = await import('../transcript-format.js');
const { printNoResults } = await import('../no-results.js');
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

describe('formatTranscriptTable (PAN-3771 ac4)', () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints a row containing the conversation id, title and matchTier, and a Mode: transcript footer', () => {
    formatTranscriptTable([hit()], { offset: 0, durationMs: 42, semantic: null });
    const row = logs.find((line) => line.includes('conv-flywheel-1'));
    expect(row).toBeDefined();
    expect(row).toContain('Flywheel loop fix');
    expect(row).toContain('text');
    expect(logs.some((line) => line.includes('Mode: transcript'))).toBe(true);
  });

  it('appends the semantic note to the footer when one applies', () => {
    formatTranscriptTable([hit()], { offset: 0, durationMs: 42, semantic: { state: 'off' } });
    expect(logs.some((line) => line.includes('keyword and title matches only'))).toBe(true);
  });

  it('shows the 1-indexed offset window in the footer', () => {
    formatTranscriptTable([hit(), hit({ conversationId: 'conv-flywheel-2' })], { offset: 5, durationMs: 10, semantic: null });
    expect(logs.some((line) => line.includes('showing 6–7'))).toBe(true);
  });
});

describe('formatTranscriptBrief and formatTranscriptIds', () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { logs.push(line); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('brief prints one line per hit with the title and an excerpt', () => {
    formatTranscriptBrief([hit()]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('conv-flywheel-1');
    expect(logs[0]).toContain('Flywheel loop fix');
  });

  it('ids prints only the conversation id, one per line', () => {
    formatTranscriptIds([hit(), hit({ conversationId: 'conv-flywheel-2' })]);
    expect(logs).toEqual(['conv-flywheel-1', 'conv-flywheel-2']);
  });
});

describe('excerptLine', () => {
  it('strips the excerpt markers when there are no segments', () => {
    expect(excerptLine(hit())).toBe('the flywheel keeps the pipeline moving');
  });

  it('joins segments, bolding matches (chalk identity in tests)', () => {
    const withSegments = hit({ excerptSegments: [{ text: 'the ', match: false }, { text: 'flywheel', match: true }] });
    expect(excerptLine(withSegments)).toBe('the flywheel');
  });

  it('collapses whitespace runs and trims', () => {
    const messy = hit({ excerpt: '  the   flywheel  \n keeps moving  ' });
    expect(excerptLine(messy)).toBe('the flywheel keeps moving');
  });

  it('cuts to 160 characters with an ellipsis', () => {
    const long = hit({ excerpt: 'x'.repeat(200) });
    const line = excerptLine(long);
    expect(line.length).toBe(160);
    expect(line.endsWith('…')).toBe(true);
  });
});

describe('semanticNote', () => {
  it('returns null for a null status', () => {
    expect(semanticNote(null)).toBeNull();
  });

  it('returns null for state ok', () => {
    expect(semanticNote({ state: 'ok' })).toBeNull();
  });

  it('describes state off', () => {
    expect(semanticNote({ state: 'off' })).toBe('keyword and title matches only');
  });

  it('describes a dropped timed-out leg', () => {
    expect(semanticNote({ state: 'dropped', reason: 'timed-out' })).toBe('meaning-based matches skipped (took too long)');
  });

  it('describes a dropped embed-failed leg', () => {
    expect(semanticNote({ state: 'dropped', reason: 'embed-failed' })).toBe('meaning-based matches skipped (embedding failed)');
  });

  it('describes a building index with its progress percent', () => {
    expect(semanticNote({ state: 'building', progressPercent: 37 })).toBe('meaning-based index being prepared (37% done)');
  });
});

describe('printNoResults (PAN-3771 ac5)', () => {
  it('json logs [] to stdout and writes the reason to stderr', () => {
    const log = vi.fn();
    const error = vi.fn();
    printNoResults('json', ['No conversations matched "flywheel".'], { log, error });
    expect(log).toHaveBeenCalledWith('[]');
    expect(error).toHaveBeenCalledWith('No conversations matched "flywheel".');
  });

  it('table logs the reason to stdout', () => {
    const log = vi.fn();
    const error = vi.fn();
    printNoResults('table', ['No conversations matched "flywheel".'], { log, error });
    expect(log).toHaveBeenCalledWith('No conversations matched "flywheel".');
    expect(error).not.toHaveBeenCalled();
  });

  it('ids writes reasons to stderr only', () => {
    const log = vi.fn();
    const error = vi.fn();
    printNoResults('ids', ['No conversations matched "flywheel".'], { log, error });
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('No conversations matched "flywheel".');
  });
});
