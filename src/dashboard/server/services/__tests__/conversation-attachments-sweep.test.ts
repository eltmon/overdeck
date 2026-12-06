/**
 * PAN-6034 (WI-2): the orphan sweep keeps Home's young draft folders, deletes
 * old ones, and re-checks the database before removing any other folder.
 * The clock is injected; file ages are set with utimes, never waited for.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  snapshot: [] as string[],
  rows: new Set<string>(),
}));

vi.mock('../../../../lib/overdeck/conversations.js', () => ({
  listConversations: () => db.snapshot.map((name) => ({ name })),
  getConversationByName: (name: string) => (db.rows.has(name) ? { name } : null),
}));

import { cleanupOrphanedConversationAttachments } from '../conversation-attachments.js';

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-05T12:00:00Z');
const DRAFT = 'draft-0b6f3c1e-2a4d-4f5e-8a9b-1c2d3e4f5a6b';

const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6034-sweep-'));
  process.env.OVERDECK_HOME = home;
  db.snapshot = [];
  db.rows = new Set();
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const folder = (name: string) => join(home, 'conversation-attachments', name);

/** A folder holding one file whose mtime is `ageMs` before NOW. */
async function folderWithFile(name: string, ageMs: number): Promise<string> {
  const dir = folder(name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'shot.png');
  await writeFile(file, 'png');
  const at = new Date(NOW - ageMs);
  await utimes(file, at, at);
  return dir;
}

const sweep = () => cleanupOrphanedConversationAttachments({ now: () => NOW });

describe('cleanupOrphanedConversationAttachments', () => {
  it('keeps a draft folder whose newest file is 23 hours old', async () => {
    const dir = await folderWithFile(DRAFT, 23 * HOUR);
    await sweep();
    expect(existsSync(dir)).toBe(true);
  });

  it('deletes a draft folder whose newest file is 25 hours old', async () => {
    const dir = await folderWithFile(DRAFT, 25 * HOUR);
    await sweep();
    expect(existsSync(dir)).toBe(false);
  });

  it('judges a draft folder by its newest file', async () => {
    const dir = await folderWithFile(DRAFT, 30 * HOUR);
    const fresh = join(dir, 'new.png');
    await writeFile(fresh, 'png');
    const at = new Date(NOW - HOUR);
    await utimes(fresh, at, at);
    await sweep();
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a folder whose conversation row was created after the name snapshot', async () => {
    const dir = await folderWithFile('fresh-conv', 0);
    db.rows.add('fresh-conv');
    await sweep();
    expect(existsSync(dir)).toBe(true);
  });

  it('deletes a folder with no conversation row and no draft- prefix', async () => {
    const dir = await folderWithFile('gone-conv', 0);
    await sweep();
    expect(existsSync(dir)).toBe(false);
  });

  it('treats a draft- folder without a valid id as an ordinary orphan', async () => {
    const dir = await folderWithFile('draft-not-a-uuid', 0);
    await sweep();
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps folders of conversations in the snapshot', async () => {
    const dir = await folderWithFile('live-conv', 48 * HOUR);
    db.snapshot = ['live-conv'];
    db.rows.add('live-conv');
    await sweep();
    expect(existsSync(dir)).toBe(true);
  });
});
