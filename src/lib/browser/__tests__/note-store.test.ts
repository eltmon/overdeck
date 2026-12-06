import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserNote } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import {
  countNotesOnPage,
  deleteNote,
  deleteTabNotes,
  insertNote,
  listNotes,
  noteDir,
  noteScreenshotPath,
  saveNoteImage,
} from '../design/note-store.js';

const note = (id: string, overrides: Partial<BrowserNote> = {}): BrowserNote => ({
  id,
  tabId: 'tab-1',
  kind: 'region',
  page: {
    sanitizedUrl: 'https://shop.example/cart',
    title: 'Cart',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: '2026-12-05T21:00:00.000Z',
  },
  comment: `note ${id}`,
  intent: 'change',
  priority: 'suggestion',
  elements: [],
  regions: [{ x: 1, y: 2, width: 30, height: 40 }],
  styleChanges: [],
  screenshot: null,
  screenshotFailed: false,
  images: [],
  createdAt: '2026-12-05T21:00:00.000Z',
  ...overrides,
});

describe('browser note store (PAN-6040, D-7)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6040-browser-notes-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(() => {
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('lists a tab’s notes oldest first', async () => {
    await insertNote(note('late', { createdAt: '2026-12-05T21:00:05.000Z' }));
    await insertNote(note('early', { createdAt: '2026-12-05T21:00:01.000Z' }));
    await insertNote(note('other-tab', { tabId: 'tab-2' }));
    const notes = await listNotes('tab-1');
    expect(notes.map((n) => n.id)).toEqual(['early', 'late']);
    expect(notes[0]).toEqual(note('early', { createdAt: '2026-12-05T21:00:01.000Z' }));
  });

  it('counts notes on one page only', async () => {
    const second = { ...note('x').page, sanitizedUrl: 'https://shop.example/second' };
    await insertNote(note('a'));
    await insertNote(note('b'));
    await insertNote(note('c', { page: second }));
    await insertNote(note('d', { tabId: 'tab-2' }));
    expect(await countNotesOnPage('tab-1', 'https://shop.example/cart')).toBe(2);
    expect(await countNotesOnPage('tab-1', 'https://shop.example/second')).toBe(1);
    expect(await countNotesOnPage('tab-3', 'https://shop.example/cart')).toBe(0);
  });

  it('skips a row with broken JSON with one warning', async () => {
    await insertNote(note('good'));
    await listNotes('tab-1');
    const insert = getOverdeckDatabase().prepare(
      'INSERT INTO browser_notes (note_id, tab_id, page_url, created_at, note_json) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('broken-1', 'tab-1', 'https://shop.example/cart', 1, '{not json');
    insert.run('broken-2', 'tab-1', 'https://shop.example/cart', 2, '{"id":"broken-2"}');
    const warn = vi.fn();
    const notes = await listNotes('tab-1', warn);
    expect(notes.map((n) => n.id)).toEqual(['good']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('broken-1, broken-2');
  });

  it('deletes one note and its screenshot', async () => {
    await insertNote(note('a'));
    await insertNote(note('b'));
    const png = noteScreenshotPath('tab-1', 'a');
    mkdirSync(noteDir('tab-1'), { recursive: true });
    writeFileSync(png, 'png');
    expect(await deleteNote('tab-1', 'a')).toBe(true);
    expect(existsSync(png)).toBe(false);
    expect(await deleteNote('tab-1', 'a')).toBe(false);
    expect((await listNotes('tab-1')).map((n) => n.id)).toEqual(['b']);
  });

  it('deleteTabNotes removes the rows and the directory', async () => {
    await insertNote(note('a'));
    await insertNote(note('b', { tabId: 'tab-2' }));
    await saveNoteImage('tab-1', new Uint8Array([1, 2, 3]), 'shot.png', 'image/png');
    expect(existsSync(noteDir('tab-1'))).toBe(true);
    await deleteTabNotes('tab-1');
    expect(await listNotes('tab-1')).toEqual([]);
    expect(existsSync(noteDir('tab-1'))).toBe(false);
    expect((await listNotes('tab-2')).map((n) => n.id)).toEqual(['b']);
  });

  it('saveNoteImage writes under notes/<tabId>/images/', async () => {
    const image = await saveNoteImage('tab-1', new Uint8Array([1, 2, 3, 4]), 'paste.jpg', 'image/jpeg');
    expect(image.path).toBe(join(home, 'browser', 'notes', 'tab-1', 'images', `${image.id}.jpg`));
    expect(statSync(image.path).size).toBe(4);
    expect(image).toMatchObject({ name: 'paste.jpg', mimeType: 'image/jpeg' });
  });

  it('refuses an unsupported image type and a tab id that is not a path segment', async () => {
    await expect(saveNoteImage('tab-1', new Uint8Array([1]), 'a.svg', 'image/svg+xml')).rejects.toThrow(
      'unsupported note image type',
    );
    expect(() => noteDir('../escape')).toThrow('not a valid tab id');
    expect(() => noteDir('a/b')).toThrow('not a valid tab id');
  });
});
