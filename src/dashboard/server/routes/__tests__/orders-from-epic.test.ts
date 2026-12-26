/**
 * PAN-6398 WI-3: POST /api/orders/from-epic previews and writes an order book
 * built from an epic's children. The sequence and titles are injected; books
 * live in a temp plan directory.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PickupContext } from '../../../../lib/backlog/pickup-input.js';
import type { SequenceDoc, SequenceEdge, SequenceNode } from '../../../../lib/backlog/types.js';
import { getBookAsync, listBooks } from '../../../../lib/orders/resolver.js';
import { addItems, createBook, setStatus } from '../../../../lib/orders/writer.js';
import { postOrderFromEpicPayload, type OrdersFromEpicDeps } from '../orders-from-epic.js';

function node(issue: string, rank: number, over: Partial<SequenceNode> = {}): SequenceNode {
  return {
    issue, rank, size: 'M', importance: 'high', score: 50, condition: 'ok',
    dependsOn: [], zones: [], why: '', gate: 'auto', planning: 'auto', ...over,
  };
}
const unblocks = (from: string, to: string): SequenceEdge => ({ from, to, type: 'unblocks', source: 'github-ref', confidence: 1 });
const contains = (from: string, to: string): SequenceEdge => ({ from, to, type: 'contains', source: 'github-ref', confidence: 1 });

const CHILDREN: Array<[string, number]> = [
  ['PAN-6146', 285], ['PAN-6147', 286], ['PAN-6148', 287], ['PAN-6149', 288], ['PAN-6150', 290], ['PAN-6141', 292],
];
const UNBLOCKS: Array<[string, string]> = [
  ['PAN-6146', 'PAN-6141'], ['PAN-6146', 'PAN-6147'], ['PAN-6146', 'PAN-6150'],
  ['PAN-6147', 'PAN-6148'], ['PAN-6147', 'PAN-6149'], ['PAN-6147', 'PAN-6150'],
  ['PAN-6148', 'PAN-6149'], ['PAN-6148', 'PAN-6150'], ['PAN-6149', 'PAN-6150'],
];

function workedDoc(extraEdges: SequenceEdge[] = []): SequenceDoc {
  return {
    version: 2, project: 'overdeck', generatedAt: '2026-12-21T00:00:00Z', model: 'test', pass: 'creation', openCount: 7,
    zones: [],
    nodes: [node('PAN-6139', 280, { isEpic: true }), ...CHILDREN.map(([id, rank]) => node(id, rank))],
    edges: [
      ...CHILDREN.map(([id]) => contains('PAN-6139', id)),
      ...UNBLOCKS.map(([from, to]) => unblocks(from, to)),
      ...extraEdges,
    ],
  };
}

function context(doc: SequenceDoc, closed: string[] = []): () => Promise<PickupContext> {
  return async () => ({
    read: { kind: 'ok', doc, mtimeMs: 0, size: 0 },
    lk: {
      labels: () => [],
      isPlanned: () => false,
      isInPipeline: () => false,
      isClosed: (id) => closed.includes(id),
      workspaceIssues: [],
    },
  });
}

let stateRoot: string;
const now = new Date('2026-12-21T12:00:00Z');

function deps(doc: SequenceDoc = workedDoc()): OrdersFromEpicDeps {
  return {
    stateRoot: () => stateRoot,
    now: () => now,
    actor: () => 'test',
    pickupContext: context(doc),
    titles: () => new Map([['PAN-6139', 'Connect epic'], ['PAN-6146', 'First child']]),
  };
}

const orderFiles = () => (existsSync(join(stateRoot, 'orders')) ? readdirSync(join(stateRoot, 'orders')).sort() : []);
const WORKED_ORDER = ['PAN-6146', 'PAN-6147', 'PAN-6148', 'PAN-6149', 'PAN-6150', 'PAN-6141'];

beforeEach(() => {
  stateRoot = mkdtempSync(join(tmpdir(), 'orders-from-epic-'));
});
afterEach(() => {
  rmSync(stateRoot, { recursive: true, force: true });
});

describe('postOrderFromEpicPayload', () => {
  it('returns the worked example in a dry run and writes nothing', async () => {
    const result = await postOrderFromEpicPayload({ epic: 'pan-6139', dryRun: true }, deps());
    expect(result.status).toBe(200);
    const body = result.body as { items: Array<{ issue: string; order: number; title: string | null; prereqs: Array<{ label: string }> }>; target: unknown; written: boolean; bookId: string | null; laneAConcurrency: number; epicTitle: string | null };
    expect(body.items.map((item) => item.issue)).toEqual(WORKED_ORDER);
    expect(body.items.map((item) => item.order)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(body.items[0]!.title).toBe('First child');
    expect(body.items[1]!.prereqs.map((prereq) => prereq.label)).toEqual(['PAN-6146 (dependency)']);
    expect(body.target).toEqual({ kind: 'new', name: 'Connect epic' });
    expect(body.epicTitle).toBe('Connect epic');
    expect(body.written).toBe(false);
    expect(body.bookId).toBeNull();
    expect(body.laneAConcurrency).toBe(1);
    expect(orderFiles()).toEqual([]);
  });

  it('creates one draft book named from the epic title with every item in Lane A', async () => {
    const result = await postOrderFromEpicPayload({ epic: 'PAN-6139', dryRun: false }, deps());
    expect(result.status).toBe(200);
    const body = result.body as { written: boolean; bookId: string };
    expect(body.written).toBe(true);
    expect(body.bookId).toBe('2026-12-21-connect-epic');
    const books = listBooks(stateRoot);
    expect(books).toHaveLength(1);
    const book = books[0]!;
    expect(book.name).toBe('Connect epic');
    expect(book.status).toBe('draft');
    expect(book.items.every((item) => item.lane === 'A' && item.reVerify === false)).toBe(true);
    const sorted = [...book.items].sort((a, b) => a.order - b.order);
    expect(sorted.map((item) => item.issue)).toEqual(WORKED_ORDER);
    expect(sorted.map((item) => item.prereqs)).toEqual([[], ['PAN-6146'], ['PAN-6147'], ['PAN-6148'], ['PAN-6149'], ['PAN-6146']]);
  });

  it('numbers new items after the two Lane A items an existing book already holds', async () => {
    await createBook(stateRoot, { id: '2026-12-01-book', name: 'Existing' });
    await addItems(stateRoot, '2026-12-01-book', [
      { issue: 'PAN-1', lane: 'A', order: 1, prereqs: [], reVerify: false },
      { issue: 'PAN-2', lane: 'A', order: 2, prereqs: [], reVerify: false },
    ], 'test');
    const dry = await postOrderFromEpicPayload({ epic: 'PAN-6139', bookId: '2026-12-01-book', dryRun: true }, deps());
    expect((dry.body as { items: Array<{ order: number }> }).items.map((item) => item.order)).toEqual([3, 4, 5, 6, 7, 8]);

    const result = await postOrderFromEpicPayload({ epic: 'PAN-6139', bookId: '2026-12-01-book', dryRun: false }, deps());
    expect(result.status).toBe(200);
    const book = (await getBookAsync(stateRoot, '2026-12-01-book'))!;
    const laneA = book.items.filter((item) => item.lane === 'A').sort((a, b) => a.order - b.order);
    expect(laneA.map((item) => item.issue)).toEqual(['PAN-1', 'PAN-2', ...WORKED_ORDER]);
    expect(laneA.map((item) => item.order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('skips a child that belongs to another book and does not write it', async () => {
    await createBook(stateRoot, { id: '2026-12-01-other', name: 'Other' });
    await addItems(stateRoot, '2026-12-01-other', [{ issue: 'PAN-6141', lane: 'A', order: 1, prereqs: [], reVerify: false }], 'test');
    const result = await postOrderFromEpicPayload({ epic: 'PAN-6139', name: 'Epic book', dryRun: false }, deps());
    expect(result.status).toBe(200);
    const body = result.body as { bookId: string; skipped: Array<{ issue: string; reason: string; bookId?: string }> };
    expect(body.skipped).toEqual([expect.objectContaining({ issue: 'PAN-6141', reason: 'other-book', bookId: '2026-12-01-other' })]);
    const book = (await getBookAsync(stateRoot, body.bookId))!;
    expect(book.name).toBe('Epic book');
    expect(book.items.map((item) => item.issue)).not.toContain('PAN-6141');
    expect(book.items).toHaveLength(5);
  });

  it('answers 409 for an archived target and writes nothing', async () => {
    await createBook(stateRoot, { id: '2026-12-01-old', name: 'Old' });
    await setStatus(stateRoot, '2026-12-01-old', 'complete');
    const before = orderFiles();
    const result = await postOrderFromEpicPayload({ epic: 'PAN-6139', bookId: '2026-12-01-old', dryRun: false }, deps());
    expect(result).toEqual({ status: 409, body: { error: 'Order book 2026-12-01-old is archived; unarchive it first' } });
    expect(orderFiles()).toEqual(before);
    expect((await getBookAsync(stateRoot, '2026-12-01-old'))!.items).toEqual([]);
  });

  it('answers 404 for an unknown target', async () => {
    const result = await postOrderFromEpicPayload({ epic: 'PAN-6139', bookId: '2026-12-01-missing', dryRun: true }, deps());
    expect(result).toEqual({ status: 404, body: { error: 'Order book not found: 2026-12-01-missing' } });
  });

  it('answers 409 with the cycle message for a cycle and writes nothing', async () => {
    // PAN-6141 blocks the epic, so it blocks PAN-6146, which blocks PAN-6141.
    const result = await postOrderFromEpicPayload(
      { epic: 'PAN-6139', dryRun: false },
      deps(workedDoc([unblocks('PAN-6141', 'PAN-6139')])),
    );
    expect(result.status).toBe(409);
    expect((result.body as { error: string }).error).toMatch(/^dependency cycle: (PAN-\d+ → )+PAN-\d+$/);
    expect(orderFiles()).toEqual([]);
  });

  it('answers 409 and creates no book when no member can be written', async () => {
    const doc = workedDoc();
    const result = await postOrderFromEpicPayload(
      { epic: 'PAN-6139', dryRun: false },
      { ...deps(doc), pickupContext: context(doc, CHILDREN.map(([id]) => id)) },
    );
    expect(result.status).toBe(409);
    expect((result.body as { error: string }).error).toMatch(/^Nothing to add from PAN-6139: PAN-6141 is closed\./);
    expect(orderFiles()).toEqual([]);
  });

  it('answers 400 without dryRun or with both bookId and name', async () => {
    expect(await postOrderFromEpicPayload({ epic: 'PAN-6139' }, deps()))
      .toEqual({ status: 400, body: { error: 'dryRun is required and must be a boolean' } });
    expect(await postOrderFromEpicPayload({ epic: 'PAN-6139', bookId: 'b', name: 'n', dryRun: true }, deps()))
      .toEqual({ status: 400, body: { error: 'give bookId or name, not both' } });
    expect(await postOrderFromEpicPayload({ dryRun: true }, deps()))
      .toEqual({ status: 400, body: { error: 'epic is required' } });
  });

  it('answers 404 for an epic that is not in the sequence', async () => {
    expect(await postOrderFromEpicPayload({ epic: 'PAN-1', dryRun: true }, deps()))
      .toEqual({ status: 404, body: { error: 'PAN-1 is not in the backlog sequence' } });
  });
});
