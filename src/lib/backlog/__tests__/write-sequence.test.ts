import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeSequenceMd, parseSequenceMd } from '../sequence-io.js';
import { parseSequenceJson } from '../types.js';
import type { SequenceDoc } from '../types.js';
import { parseSequenceJson as parseSequenceJsonV1 } from './fixtures/parse-sequence-v1.js';

const SAMPLE_DOC: SequenceDoc = {
  version: 1,
  project: 'overdeck',
  generatedAt: '2026-06-19T00:00:00Z',
  model: 'claude-opus-4-8',
  pass: 'creation',
  openCount: 3,
  zones: [],
  nodes: [
    { issue: 'PAN-1', rank: 1, size: 'M', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'Foundation.', gate: 'auto', planning: 'auto' },
    { issue: 'PAN-2', rank: 2, size: 'S', importance: 'medium', score: 70, condition: 'ok', dependsOn: ['PAN-1'], zones: [], why: 'Depends on PAN-1.', gate: 'auto', planning: 'skip', rationale: 'Full paragraph for top-tier.' },
    { issue: 'PAN-3', rank: 3, size: 'L', importance: 'low', score: 50, condition: 'needs-refinement', dependsOn: [], zones: [], why: 'Long tail.', gate: 'blocked', planning: 'interactive' },
  ],
  edges: [],
};

describe('writeSequenceMd + parseSequenceMd round-trip', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('round-trips a SequenceDoc through write → parse', () => {
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const result = parseSequenceMd(md);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.nodes).toHaveLength(3);
      expect(result.doc.project).toBe('overdeck');
      expect(result.doc.nodes[0].issue).toBe('PAN-1');
    }
  });

  it('renders an epic column with a mark only for isEpic nodes', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1', isEpic: true },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2' },
      ],
      // PAN-1 must not contain PAN-2 here: the depends-on cell now comes from
      // edges, not the (ignored on version 2) dependsOn field.
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'github-ref', confidence: 1 }],
    };
    writeSequenceMd(tmpDir, doc);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');

    expect(md).toContain('| rank | issue | size | importance | condition | epic | depends-on | zones | why |');
    expect(md).toContain('| 1 | PAN-1 | M | high | ok | ✓ |  |  | Foundation. |');
    expect(md).toContain('| 2 | PAN-2 | S | medium | ok |  | PAN-1 |  | Depends on PAN-1. |');
  });

  it('preserves isEpic nodes and contains edges through the machine block', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1', isEpic: true },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2', dependsOn: [] },
      ],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 }],
    };
    writeSequenceMd(tmpDir, doc);
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.nodes.find((n) => n.issue === 'PAN-1')?.isEpic).toBe(true);
      expect(result.doc.nodes.find((n) => n.issue === 'PAN-2')?.isEpic).toBeUndefined();
      expect(result.doc.edges).toEqual([{ from: 'PAN-1', to: 'PAN-2', type: 'contains', source: 'github-ref', confidence: 1 }]);
    }
  });

  it('includes rationale paragraph only for top-tier nodes with rationale field', () => {
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    expect(md).toContain('Full paragraph for top-tier.');
  });

  it('footprint for 522 nodes stays under 65k tokens (characters proxy)', () => {
    const bigDoc: SequenceDoc = {
      ...SAMPLE_DOC,
      openCount: 522,
      nodes: Array.from({ length: 522 }, (_, i) => ({
        issue: `PAN-${i + 1}`,
        rank: i + 1,
        size: 'M' as const,
        importance: 'medium' as const,
        score: 50,
        condition: 'ok' as const,
        dependsOn: [],
        zones: [],
        why: `Short why for PAN-${i + 1}.`,
        gate: 'auto' as const,
        planning: 'auto' as const,
        rationale: i < 80 ? `Rationale paragraph for issue ${i + 1}, covering the motivation in detail.` : undefined,
      })),
    };
    writeSequenceMd(tmpDir, bigDoc);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    // 65k tokens ~ 260k chars (4 chars/token). Using a generous 300k as proxy.
    expect(md.length).toBeLessThan(300_000);
  });
});

describe('writeSequenceMd – merge-preservation (FR-13, FR-15, FR-16, FR-17)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-merge-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function makeDoc(overrides: Partial<SequenceDoc>): SequenceDoc {
    return { ...SAMPLE_DOC, ...overrides };
  }

  it('preserves operator-set gate (ready/blocked) across re-sequence', () => {
    // Write initial doc with operator-set gates
    const initial = makeDoc({
      nodes: [
        { issue: 'PAN-1', rank: 1, size: 'S', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'First.', gate: 'blocked', planning: 'auto' },
        { issue: 'PAN-2', rank: 2, size: 'S', importance: 'medium', score: 70, condition: 'ok', dependsOn: [], zones: [], why: 'Second.', gate: 'ready', planning: 'auto' },
      ],
    });
    writeSequenceMd(tmpDir, initial);

    // Re-sequence: AI resets gates back to auto
    const resequenced = makeDoc({
      nodes: [
        { issue: 'PAN-1', rank: 1, size: 'S', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'First.', gate: 'auto', planning: 'auto' },
        { issue: 'PAN-2', rank: 2, size: 'S', importance: 'medium', score: 70, condition: 'ok', dependsOn: [], zones: [], why: 'Second.', gate: 'auto', planning: 'auto' },
      ],
    });
    writeSequenceMd(tmpDir, resequenced);

    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const result = parseSequenceMd(md);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byIssue = new Map(result.doc.nodes.map((n) => [n.issue, n]));
    expect(byIssue.get('PAN-1')?.gate).toBe('blocked');
    expect(byIssue.get('PAN-2')?.gate).toBe('ready');
  });

  it('preserves operator-set planning policy across re-sequence', () => {
    const initial = makeDoc({
      nodes: [
        { issue: 'PAN-1', rank: 1, size: 'S', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'First.', gate: 'auto', planning: 'interactive' },
      ],
    });
    writeSequenceMd(tmpDir, initial);

    const resequenced = makeDoc({
      nodes: [
        { issue: 'PAN-1', rank: 1, size: 'S', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'First.', gate: 'auto', planning: 'auto' },
      ],
    });
    writeSequenceMd(tmpDir, resequenced);

    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const result = parseSequenceMd(md);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.nodes[0].planning).toBe('interactive');
  });

  it('pins in-pipeline issue rank/why/rationale when workspace dir exists', () => {
    // Create workspace dir to mark PAN-1 as in-pipeline
    mkdirSync(join(tmpDir, 'workspaces', 'feature-pan-1'), { recursive: true });

    const initial = makeDoc({
      nodes: [
        { issue: 'PAN-1', rank: 1, size: 'S', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'Original why.', gate: 'auto', planning: 'auto', rationale: 'Original rationale.' },
        { issue: 'PAN-2', rank: 2, size: 'S', importance: 'medium', score: 50, condition: 'ok', dependsOn: [], zones: [], why: 'Not pinned.', gate: 'auto', planning: 'auto' },
      ],
    });
    writeSequenceMd(tmpDir, initial);

    // Re-sequence tries to change rank/why for PAN-1 (in-pipeline)
    const resequenced = makeDoc({
      nodes: [
        { issue: 'PAN-2', rank: 1, size: 'S', importance: 'medium', score: 60, condition: 'ok', dependsOn: [], zones: [], why: 'Moved up.', gate: 'auto', planning: 'auto' },
        { issue: 'PAN-1', rank: 2, size: 'S', importance: 'high', score: 90, condition: 'ok', dependsOn: [], zones: [], why: 'Changed why.', gate: 'auto', planning: 'auto', rationale: 'Changed rationale.' },
      ],
    });
    writeSequenceMd(tmpDir, resequenced);

    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const result = parseSequenceMd(md);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pan1 = result.doc.nodes.find((n) => n.issue === 'PAN-1');
    expect(pan1?.rank).toBe(1);
    expect(pan1?.why).toBe('Original why.');
    expect(pan1?.rationale).toBe('Original rationale.');
  });

  it('preserves operator edges and drops ai-inferred duplicates replaced by re-sequence', () => {
    const nodes = [
      { issue: 'PAN-1', rank: 1, size: 'S' as const, importance: 'high' as const, score: 90, condition: 'ok' as const, dependsOn: [], zones: [], why: 'First.', gate: 'auto' as const, planning: 'auto' as const },
      { issue: 'PAN-2', rank: 2, size: 'S' as const, importance: 'high' as const, score: 90, condition: 'ok' as const, dependsOn: [], zones: [], why: 'Second.', gate: 'auto' as const, planning: 'auto' as const },
      { issue: 'PAN-3', rank: 3, size: 'S' as const, importance: 'high' as const, score: 90, condition: 'ok' as const, dependsOn: [], zones: [], why: 'Third.', gate: 'auto' as const, planning: 'auto' as const },
      { issue: 'PAN-4', rank: 4, size: 'S' as const, importance: 'high' as const, score: 90, condition: 'ok' as const, dependsOn: [], zones: [], why: 'Fourth.', gate: 'auto' as const, planning: 'auto' as const },
    ];
    const initial = makeDoc({
      nodes,
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-3', type: 'unblocks', source: 'ai-inferred', confidence: 0.7 },
      ],
    });
    writeSequenceMd(tmpDir, initial);

    // Re-sequence provides new ai-inferred edges but no operator edge
    const resequenced = makeDoc({
      nodes,
      edges: [
        { from: 'PAN-3', to: 'PAN-4', type: 'unblocks', source: 'ai-inferred', confidence: 0.5 },
      ],
    });
    writeSequenceMd(tmpDir, resequenced);

    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const result = parseSequenceMd(md);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const operatorEdges = result.doc.edges.filter((e) => e.source === 'operator');
    expect(operatorEdges).toHaveLength(1);
    expect(operatorEdges[0].from).toBe('PAN-1');
    // New ai-inferred edge is present
    expect(result.doc.edges.some((e) => e.from === 'PAN-3')).toBe(true);
    // Old ai-inferred edge from initial is not preserved
    expect(result.doc.edges.some((e) => e.from === 'PAN-2' && e.source === 'ai-inferred')).toBe(false);
  });
});

describe('writeSequenceMd – operatorEdit mode resets gate/planning (FR-15/FR-17)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-reset-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function makeNode(issue: string, gate: 'auto' | 'ready' | 'blocked', planning: 'auto' | 'skip' | 'interactive') {
    return { issue, rank: 1, size: 'S' as const, importance: 'medium' as const, score: 50, condition: 'ok' as const, dependsOn: [], zones: [], why: 'Why.', gate, planning };
  }

  function makeDoc(gate: 'auto' | 'ready' | 'blocked', planning: 'auto' | 'skip' | 'interactive'): SequenceDoc {
    return { ...SAMPLE_DOC, nodes: [makeNode('PAN-1', gate, planning)] };
  }

  it('resets blocked -> auto when operatorEdit: true', () => {
    writeSequenceMd(tmpDir, makeDoc('blocked', 'auto'));
    writeSequenceMd(tmpDir, makeDoc('auto', 'auto'), { operatorEdit: true });
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.doc.nodes[0].gate).toBe('auto');
  });

  it('resets ready -> auto when operatorEdit: true', () => {
    writeSequenceMd(tmpDir, makeDoc('ready', 'auto'));
    writeSequenceMd(tmpDir, makeDoc('auto', 'auto'), { operatorEdit: true });
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.doc.nodes[0].gate).toBe('auto');
  });

  it('resets interactive -> auto when operatorEdit: true', () => {
    writeSequenceMd(tmpDir, makeDoc('auto', 'interactive'));
    writeSequenceMd(tmpDir, makeDoc('auto', 'auto'), { operatorEdit: true });
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.doc.nodes[0].planning).toBe('auto');
  });

  it('resets skip -> auto when operatorEdit: true', () => {
    writeSequenceMd(tmpDir, makeDoc('auto', 'skip'));
    writeSequenceMd(tmpDir, makeDoc('auto', 'auto'), { operatorEdit: true });
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.doc.nodes[0].planning).toBe('auto');
  });

  it('AI re-sequence (no operatorEdit) still preserves prior non-auto gate/planning', () => {
    writeSequenceMd(tmpDir, makeDoc('blocked', 'interactive'));
    writeSequenceMd(tmpDir, makeDoc('auto', 'auto')); // no operatorEdit flag
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.nodes[0].gate).toBe('blocked');
      expect(result.doc.nodes[0].planning).toBe('interactive');
    }
  });
});

describe('writeSequenceMd change detection (PAN-5357)', () => {
  let tmpDir: string;
  const seqPath = () => join(tmpDir, '.pan/backlog/sequence.md');
  const manifestPath = () => join(tmpDir, '.pan/backlog/manifest.json');
  const examinedPath = () => join(tmpDir, '.pan/backlog/examined-manifest.json');
  const keyPath = () => join(tmpDir, '.pan/backlog/order-key.txt');
  const examinedKeyPath = () => join(tmpDir, '.pan/backlog/examined-order-key.txt');

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-changedetect-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('returns written:false and keeps the bytes when only generatedAt differs', () => {
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    const priorBytes = readFileSync(seqPath(), 'utf-8');
    const past = new Date('2020-01-01');
    utimesSync(seqPath(), past, past);

    const result = writeSequenceMd(tmpDir, { ...SAMPLE_DOC, generatedAt: '2026-06-20T00:00:00Z' });

    expect(result).toEqual({ written: false });
    expect(readFileSync(seqPath(), 'utf-8')).toBe(priorBytes);
    expect(readFileSync(seqPath(), 'utf-8')).toContain('2026-06-19T00:00:00Z');
    expect(statSync(seqPath()).mtimeMs).toBeGreaterThan(past.getTime());
  });

  it('treats a permuted node and edge order as unchanged', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'github-ref', confidence: 0.4 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'github-ref', confidence: 0.9 },
        { from: 'PAN-2', to: 'PAN-3', type: 'unblocks', source: 'ai-inferred', confidence: 0.7 },
      ],
    };
    writeSequenceMd(tmpDir, doc);

    const reversed: SequenceDoc = {
      ...doc,
      generatedAt: '2026-06-20T00:00:00Z',
      nodes: [...doc.nodes].reverse(),
      edges: [...doc.edges].reverse(),
    };
    const result = writeSequenceMd(tmpDir, reversed);

    expect(result).toEqual({ written: false });
  });

  it('writes when a rank changes', () => {
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    const swapped: SequenceDoc = {
      ...SAMPLE_DOC,
      generatedAt: '2026-06-20T00:00:00Z',
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, rank: 2 },
        { ...SAMPLE_DOC.nodes[1]!, rank: 1 },
        SAMPLE_DOC.nodes[2]!,
      ],
    };

    const result = writeSequenceMd(tmpDir, swapped);

    expect(result).toEqual({ written: true });
    expect(readFileSync(seqPath(), 'utf-8')).toContain('2026-06-20T00:00:00Z');
  });

  it('does not touch mtime on an unchanged operator edit', () => {
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    const past = new Date('2020-01-01');
    utimesSync(seqPath(), past, past);

    const result = writeSequenceMd(tmpDir, { ...SAMPLE_DOC, generatedAt: '2026-06-20T00:00:00Z' }, { operatorEdit: true });

    expect(result).toEqual({ written: false });
    expect(statSync(seqPath()).mtimeMs).toBe(past.getTime());
  });

  it('writes when no prior file exists', () => {
    const result = writeSequenceMd(tmpDir, SAMPLE_DOC);
    expect(result).toEqual({ written: true });
  });

  it('an AI write copies manifest.json to examined-manifest.json', () => {
    mkdirSync(join(tmpDir, '.pan/backlog'), { recursive: true });
    writeFileSync(manifestPath(), '[{"id":"PAN-1"}]', 'utf-8');

    writeSequenceMd(tmpDir, SAMPLE_DOC);
    expect(readFileSync(examinedPath(), 'utf-8')).toBe('[{"id":"PAN-1"}]');

    writeFileSync(manifestPath(), '[{"id":"PAN-2"}]', 'utf-8');
    const result = writeSequenceMd(tmpDir, { ...SAMPLE_DOC, generatedAt: '2026-06-20T00:00:00Z' });

    expect(result).toEqual({ written: false });
    expect(readFileSync(examinedPath(), 'utf-8')).toBe('[{"id":"PAN-2"}]');
  });

  it('an AI write copies order-key.txt to examined-order-key.txt, also when the ranking is unchanged (PAN-7460)', () => {
    mkdirSync(join(tmpDir, '.pan/backlog'), { recursive: true });
    writeFileSync(keyPath(), 'key-one', 'utf-8');

    writeSequenceMd(tmpDir, SAMPLE_DOC);
    expect(readFileSync(examinedKeyPath(), 'utf-8')).toBe('key-one');

    writeFileSync(keyPath(), 'key-two', 'utf-8');
    const result = writeSequenceMd(tmpDir, { ...SAMPLE_DOC, generatedAt: '2026-06-20T00:00:00Z' });

    expect(result).toEqual({ written: false });
    expect(readFileSync(examinedKeyPath(), 'utf-8')).toBe('key-two');
  });

  it('an operator edit records no examined order key (PAN-7460)', () => {
    mkdirSync(join(tmpDir, '.pan/backlog'), { recursive: true });
    writeFileSync(keyPath(), 'key-one', 'utf-8');

    writeSequenceMd(tmpDir, SAMPLE_DOC, { operatorEdit: true });

    expect(existsSync(examinedKeyPath())).toBe(false);
  });

  it('an operator edit never writes examined-manifest.json', () => {
    mkdirSync(join(tmpDir, '.pan/backlog'), { recursive: true });
    writeFileSync(manifestPath(), '[{"id":"PAN-1"}]', 'utf-8');
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    rmSync(examinedPath(), { force: true });

    const changed: SequenceDoc = { ...SAMPLE_DOC, nodes: [{ ...SAMPLE_DOC.nodes[0]!, rank: 2 }, { ...SAMPLE_DOC.nodes[1]!, rank: 1 }, SAMPLE_DOC.nodes[2]!] };
    const result = writeSequenceMd(tmpDir, changed, { operatorEdit: true });

    expect(result).toEqual({ written: true });
    expect(existsSync(examinedPath())).toBe(false);
  });
});

describe('writeSequenceMd – canonicalization (PAN-6394)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-canon-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('an operator edit stores only a dismissed operator edge over a duplicate ai-inferred one, and the blocker is absent from dependsOn (canonicalize-sequence.ac2)', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1' },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2', dependsOn: [] },
      ],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'ai-inferred', confidence: 0.9 },
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true },
      ],
    };
    writeSequenceMd(tmpDir, doc, { operatorEdit: true });
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.edges).toHaveLength(1);
    expect(result.doc.edges[0]).toMatchObject({ source: 'operator', dismissed: true });
    expect(result.doc.nodes.find((n) => n.issue === 'PAN-2')?.dependsOn).toEqual([]);
  });

  it('parsing and submitting a written document again returns written: false (canonicalize-sequence.ac5)', () => {
    // Parse before the first write, same as the real pipeline (the CLI always
    // parses the submission before calling writeSequenceMd): otherwise the raw
    // literal's own key order (e.g. rationale after planning) would never match
    // the parser's canonical key order, and the comparison below would see a
    // spurious byte difference that has nothing to do with canonicalization.
    const raw: SequenceDoc = {
      ...SAMPLE_DOC,
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-3', rank: 7 },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2', rank: 3, dependsOn: [] },
      ],
      edges: [{ from: 'PAN-2', to: 'PAN-3', type: 'unblocks', source: 'github-ref', confidence: 1 }],
    };
    const firstParse = parseSequenceJson(raw);
    expect(firstParse.ok).toBe(true);
    if (!firstParse.ok) return;

    writeSequenceMd(tmpDir, firstParse.doc);
    const written = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const parsed = parseSequenceMd(written);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = writeSequenceMd(tmpDir, { ...parsed.doc, generatedAt: '2026-06-22T00:00:00Z' });
    expect(result).toEqual({ written: false });
  });

  it('resubmitting a document with mixed AI and operator zones still returns written: false, after a sequencer write (canonicalize-sequence.ac5, review finding)', () => {
    // ai-inferred listed before operator, in both the catalog and the node's
    // zones: with no prior file, mergeOperatorState is skipped on the first
    // write, so (pre-fix) the file stored this exact order. The resubmit has
    // a prior file now, so mergeOperatorState runs and puts the operator
    // entries first — a reordering that must not count as a real change.
    const raw: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [
        { id: 'zone-a', title: 'A', paths: ['src/a/**'], source: 'ai-inferred' },
        { id: 'zone-b', title: 'B', paths: ['src/b/**'], source: 'operator' },
      ],
      nodes: [
        {
          ...SAMPLE_DOC.nodes[0]!,
          issue: 'PAN-1',
          zones: [
            { zone: 'zone-a', source: 'ai-inferred', confidence: 0.8 },
            { zone: 'zone-b', source: 'operator', confidence: 1 },
          ],
        },
      ],
      edges: [],
    };
    const firstParse = parseSequenceJson(raw);
    expect(firstParse.ok).toBe(true);
    if (!firstParse.ok) return;

    writeSequenceMd(tmpDir, firstParse.doc);
    const parsed = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = writeSequenceMd(tmpDir, { ...parsed.doc, generatedAt: '2026-06-22T00:00:00Z' });
    expect(result).toEqual({ written: false });
  });

  it('resubmitting a document with mixed AI and operator zones still returns written: false, after an operator edit (canonicalize-sequence.ac5, review finding)', () => {
    // POST /api/backlog/sequence/zone-membership appends a new operator entry
    // after any existing ai-inferred entry for the issue (operator-edits.ts
    // pushes, it does not re-sort) — simulated here directly. A later
    // sequencer pass that resubmits the identical state must not see a
    // change just because mergeOperatorState puts operator entries first.
    const afterOperatorEdit: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [
        { id: 'zone-a', title: 'A', paths: ['src/a/**'], source: 'ai-inferred' },
        { id: 'zone-b', title: 'B', paths: ['src/b/**'], source: 'operator' },
      ],
      nodes: [
        {
          ...SAMPLE_DOC.nodes[0]!,
          issue: 'PAN-1',
          zones: [
            { zone: 'zone-a', source: 'ai-inferred', confidence: 0.8 },
            { zone: 'zone-b', source: 'operator', confidence: 1 },
          ],
        },
      ],
      edges: [],
    };
    writeSequenceMd(tmpDir, afterOperatorEdit, { operatorEdit: true });
    const written = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const parsed = parseSequenceMd(written);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // The next sequencer pass re-submits the same state it just read (nothing
    // changed), with a prior file now present — mergeOperatorState runs.
    const result = writeSequenceMd(tmpDir, { ...parsed.doc, generatedAt: '2026-06-22T00:00:00Z' });
    expect(result).toEqual({ written: false });
  });

  it('a zone title containing a code fence still round-trips, and a later sequencer write still preserves operator state (review finding)', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [{ id: 'dashboard-server', title: 'Uses a ```js code fence``` in its title', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1', gate: 'blocked' },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2', dependsOn: [] },
      ],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }],
    };
    writeSequenceMd(tmpDir, doc);
    const written = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const parsed = parseSequenceMd(written);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.doc.zones[0]?.title).toBe('Uses a ```js code fence``` in its title');

    // A later sequencer pass that drops the operator's gate/dismissed edge in
    // its own submission must still have them carried forward from the file
    // it just wrote — proof the file stayed readable, not "no readable prior
    // file" silently discarding operator state.
    const resequenced: SequenceDoc = {
      ...SAMPLE_DOC,
      generatedAt: '2026-06-23T00:00:00Z',
      zones: [],
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1', gate: 'auto' },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2', dependsOn: [] },
      ],
      edges: [],
    };
    writeSequenceMd(tmpDir, resequenced);
    const after = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));

    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.doc.nodes.find((n) => n.issue === 'PAN-1')?.gate).toBe('blocked');
    expect(after.doc.edges).toContainEqual({ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true });
  });
});

describe('writeSequenceMd – operator-state preservation (PAN-6394)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-preserve-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('with no readable prior file, a sequencer write stores the submitted operator entries (preserve-operator-state.ac4)', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1', zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] },
      ],
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true }],
    };
    expect(existsSync(join(tmpDir, '.pan/backlog/sequence.md'))).toBe(false);

    writeSequenceMd(tmpDir, doc);
    const result = parseSequenceMd(readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.zones).toEqual(doc.zones);
    expect(result.doc.nodes[0]?.zones).toEqual(doc.nodes[0]!.zones);
    expect(result.doc.edges).toEqual(doc.edges);
  });

  it('a sequencer write with an enforced edge, an operator zone entry and a dismissed edge still reads with the frozen version 1 parser, and dependsOn holds exactly the enforced blockers (preserve-operator-state.ac5, D-7)', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [
        { ...SAMPLE_DOC.nodes[0]!, issue: 'PAN-1', zones: [{ zone: 'dashboard-server', source: 'operator', confidence: 1 }] },
        { ...SAMPLE_DOC.nodes[1]!, issue: 'PAN-2', dependsOn: [] },
        { ...SAMPLE_DOC.nodes[2]!, issue: 'PAN-3', dependsOn: [] },
      ],
      edges: [
        { from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 },
        { from: 'PAN-2', to: 'PAN-3', type: 'unblocks', source: 'operator', confidence: 1, dismissed: true },
      ],
    };
    writeSequenceMd(tmpDir, doc);
    const written = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    const markerIdx = written.indexOf('<!-- machine-readable; do not hand-edit below this line -->');
    const fenceMatch = written.slice(markerIdx).match(/```json\s*\n([\s\S]*?)```/);
    expect(fenceMatch).not.toBeNull();
    const rawJson = JSON.parse(fenceMatch![1]!);

    expect(parseSequenceJsonV1(rawJson).ok).toBe(true);

    const result = parseSequenceMd(written);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.nodes.find((n) => n.issue === 'PAN-2')?.dependsOn).toEqual(['PAN-1']);
    expect(result.doc.nodes.find((n) => n.issue === 'PAN-3')?.dependsOn).toEqual([]);
  });
});

describe('writeSequenceMd – zones table column (PAN-6394)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sequence-zones-column-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('writes the header "| rank | issue | size | importance | condition | epic | depends-on | zones | why |" (zones-table-column.ac1)', () => {
    writeSequenceMd(tmpDir, SAMPLE_DOC);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    expect(md).toContain('| rank | issue | size | importance | condition | epic | depends-on | zones | why |');
  });

  it('lists an operator entry as "a", an excluded entry as "not b", and an ai entry as "c (0.80)", sorted by id (zones-table-column.ac2)', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [
        { id: 'a', title: 'A', paths: ['src/a/**'], source: 'operator' },
        { id: 'b', title: 'B', paths: ['src/b/**'], source: 'operator' },
        { id: 'c', title: 'C', paths: ['src/c/**'], source: 'ai-inferred' },
      ],
      nodes: [
        {
          ...SAMPLE_DOC.nodes[0]!,
          issue: 'PAN-1',
          zones: [
            { zone: 'a', source: 'operator', confidence: 1 },
            { zone: 'b', source: 'operator', confidence: 1, excluded: true },
            { zone: 'c', source: 'ai-inferred', confidence: 0.8 },
          ],
        },
      ],
    };
    writeSequenceMd(tmpDir, doc);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    expect(md).toContain('a, not b, c (0.80)');
  });

  it('shows the operator entry only when both an operator and an ai-inferred entry name one zone (zones-table-column.ac3)', () => {
    const doc: SequenceDoc = {
      ...SAMPLE_DOC,
      zones: [{ id: 'dashboard-server', title: 'Dashboard server', paths: ['src/dashboard/server/**'], source: 'operator' }],
      nodes: [
        {
          ...SAMPLE_DOC.nodes[0]!,
          issue: 'PAN-1',
          zones: [
            { zone: 'dashboard-server', source: 'ai-inferred', confidence: 0.9 },
            { zone: 'dashboard-server', source: 'operator', confidence: 1 },
          ],
        },
      ],
    };
    writeSequenceMd(tmpDir, doc);
    const md = readFileSync(join(tmpDir, '.pan/backlog/sequence.md'), 'utf-8');
    expect(md).toContain('| dashboard-server | Foundation. |');
    expect(md).not.toContain('0.90');
  });
});
