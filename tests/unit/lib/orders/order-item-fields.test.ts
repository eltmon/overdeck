/**
 * PAN-6944: order-book items carry optional `memberProjects` and `releasePrereqs`. A book that never
 * used them must keep its bytes; the write doors replace supplied lists, keep omitted ones, clear on
 * `[]` and store each release triple once.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrderBook } from '@overdeck/contracts';
import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { previewBrief } from '../../../../src/lib/orders/brief.js';
import { getBookAsync } from '../../../../src/lib/orders/resolver.js';
import { parseOrderBookJson } from '../../../../src/lib/orders/types.js';
import { addItems, createBook, setItemRequirements } from '../../../../src/lib/orders/writer.js';

const roots: string[] = [];
const at = '2026-12-20T12:00:00.000Z';
const bookId = '2026-12-20-library';
const release = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };

function panFixture(): string {
  const root = join(mkdtempSync(join(tmpdir(), 'order-item-fields-')), '.pan');
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

/** A book file in the shape the writer stores, with no PAN-6944 fields. */
const legacyBookJson = `${JSON.stringify({
  id: bookId,
  name: 'Library',
  status: 'draft',
  settings: { laneAConcurrency: 1, posture: 'open' },
  items: [
    { issue: 'PAN-1', lane: 'A', order: 1, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator' },
    { issue: 'PAN-2', lane: 'A', order: 2, prereqs: ['PAN-1'], reVerify: true, planAtPickup: true, addedAt: at, addedBy: 'operator' },
  ],
  createdAt: at,
  updatedAt: at,
}, null, 2)}\n`;

function bookPath(root: string): string {
  return join(root, 'orders', `${bookId}.json`);
}

describe('order-book item member and release fields', () => {
  it('decodes and re-encodes a book without the new fields to byte-identical JSON', async () => {
    const parsed = parseOrderBookJson(JSON.parse(legacyBookJson));
    if (!parsed.ok) throw new Error(parsed.error);
    for (const item of parsed.book.items) {
      expect(item).not.toHaveProperty('memberProjects');
      expect(item).not.toHaveProperty('releasePrereqs');
    }
    expect(`${JSON.stringify(parsed.book, null, 2)}\n`).toBe(legacyBookJson);
    const encoded = Schema.encodeSync(OrderBook)(parsed.book);
    expect(`${JSON.stringify(encoded, null, 2)}\n`).toBe(legacyBookJson);

    // A no-op write through the write door keeps the stored bytes.
    const root = panFixture();
    mkdirSync(join(root, 'orders'), { recursive: true });
    writeFileSync(bookPath(root), legacyBookJson, 'utf8');
    const written = await setItemRequirements(root, bookId, 'PAN-2', {}, at);
    expect(written.items[1]).not.toHaveProperty('releasePrereqs');
    expect(readFileSync(bookPath(root), 'utf8')).toBe(legacyBookJson);
    expect(previewBrief(written)).toContain('- A1 PAN-1\n- A2 PAN-2 — after PAN-1; re-verify PRD; plan at pickup\n');
  });

  it('replaces supplied lists, keeps omitted ones and clears on an empty array', async () => {
    const root = panFixture();
    await createBook(root, { id: bookId, name: 'Library', createdAt: at });
    await addItems(root, bookId, [
      { issue: 'PAN-42', lane: 'A', order: 1, prereqs: [], reVerify: false, memberProjects: ['deploy'], releasePrereqs: [release] },
    ], 'operator', at);

    await setItemRequirements(root, bookId, 'PAN-42', { reVerify: true }, at);
    let item = (await getBookAsync(root, bookId))!.items[0]!;
    expect(item.releasePrereqs).toEqual([release]);
    expect(item.memberProjects).toEqual(['deploy']);
    expect(previewBrief((await getBookAsync(root, bookId))!)).toContain(
      'A1 PAN-42 — after release library v2.4.0 (LIB-7); members deploy; re-verify PRD',
    );

    // A no-op write keeps the stored bytes of an item that has the lists.
    const before = readFileSync(bookPath(root), 'utf8');
    await setItemRequirements(root, bookId, 'PAN-42', {}, at);
    expect(readFileSync(bookPath(root), 'utf8')).toBe(before);

    const other = { project: 'library', issue: 'LIB-8', tag: 'v2.5.0' };
    await setItemRequirements(root, bookId, 'PAN-42', { releasePrereqs: [other] }, at);
    item = (await getBookAsync(root, bookId))!.items[0]!;
    expect(item.releasePrereqs).toEqual([other]);
    expect(item.memberProjects).toEqual(['deploy']);

    await setItemRequirements(root, bookId, 'PAN-42', { releasePrereqs: [], memberProjects: [] }, at);
    item = (await getBookAsync(root, bookId))!.items[0]!;
    expect(item).not.toHaveProperty('releasePrereqs');
    expect(item).not.toHaveProperty('memberProjects');
    const stored = readFileSync(bookPath(root), 'utf8');
    expect(stored).not.toContain('releasePrereqs');
    expect(stored).not.toContain('memberProjects');
  });

  it('stores the same release triple and member key once', async () => {
    const root = panFixture();
    await createBook(root, { id: bookId, name: 'Library', createdAt: at });
    await addItems(root, bookId, [
      {
        issue: 'PAN-42', lane: 'A', order: 1, prereqs: [], reVerify: false,
        memberProjects: ['deploy', 'deploy'],
        releasePrereqs: [release, { ...release }],
      },
    ], 'operator', at);
    let item = (await getBookAsync(root, bookId))!.items[0]!;
    expect(item.releasePrereqs).toEqual([release]);
    expect(item.memberProjects).toEqual(['deploy']);

    const otherTag = { ...release, tag: 'v2.4.1' };
    await setItemRequirements(root, bookId, 'PAN-42', { releasePrereqs: [release, otherTag, release] }, at);
    item = (await getBookAsync(root, bookId))!.items[0]!;
    expect(item.releasePrereqs).toEqual([release, otherTag]);
  });
});
