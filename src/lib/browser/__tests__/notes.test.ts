import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BrowserGrabPage, BrowserGrabPayload, BrowserNoteCreate } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { inactiveDesignState } from '../design/design-session.js';
import { clampGrabPayload } from '../design/grab-payload.js';
import { insertNote, listNotes, noteDir } from '../design/note-store.js';
import { addNoteImage, createNote, deleteTabNote, DesignInactiveError, NotesFullError, onNotesTabClosed, type NotesDeps } from '../design/notes.js';
import { DesignScreenshotError } from '../design/screenshot.js';
import type { ServerTab } from '../host-types.js';
import type { StoredTabRow } from '../stored-tabs.js';
import { FakeCdp, hostHarness, stopServerBrowser } from './browser-host-fakes.js';

// PAN-6040 (WI-15): creating, deleting and cleaning up notes on the host.

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 40, 0, 0, 0, 30]), Buffer.alloc(16)]);

const pageFor = (url: string): BrowserGrabPage => ({
  sanitizedUrl: url,
  title: 'Cart',
  viewportWidth: 1280,
  viewportHeight: 800,
  scrollX: 0,
  scrollY: 0,
  devicePixelRatio: 1,
  capturedAt: '2026-12-05T21:00:00.000Z',
});

const payload = (selector: string): BrowserGrabPayload =>
  clampGrabPayload(
    {
      page: pageFor('https://shop.example/cart'),
      target: { tagName: 'button', selector, textSnippet: 'Pay', htmlSnippet: '<button>Pay</button>', accessibility: {}, computedStyles: {} },
    },
    'https://shop.example/cart',
  )!;

function fakeTab(url = 'https://shop.example/cart') {
  const cdp = new FakeCdp();
  const overlayCalls: string[] = [];
  cdp.reply = (method, params) => {
    if (method !== 'Runtime.evaluate') return undefined;
    overlayCalls.push(String((params as { expression?: string }).expression).replace('globalThis.__overdeckDesignOverlay.', ''));
    return { result: { value: undefined } };
  };
  const state = {
    ...inactiveDesignState({ active: true }),
    selection: [{ id: 'el_1', label: 'button#pay', rect: { x: 0, y: 0, width: 10, height: 10 } }],
    regions: [{ id: 'rg_1', rect: { x: 5, y: 6, width: 70, height: 80 } }],
    styleChanges: [{ property: 'margin' as const, previousValue: '0px', value: '12px' }],
  };
  const tab = {
    tabId: 'tab-1',
    cdp,
    page: { url: () => url },
    design: { active: true, tool: 'select', theme: { ring: '#000', ringForeground: '#fff', labelFont: 'mono' }, contextId: 7, state, graceTimer: null },
  } as unknown as ServerTab;
  return { tab, overlayCalls };
}

const deps = (over: Partial<NotesDeps> = {}): NotesDeps => ({
  captureElements: async (_tab, ids) => ids.map((id) => payload(`#${id}`)),
  cropSelection: async () => ({ png: PNG, width: 40, height: 30, bytes: PNG.length }),
  readPage: async (tab) => pageFor(tab.page.url()),
  now: () => new Date('2026-12-05T21:00:00.000Z'),
  ...over,
});

/** A restore list holding one unloaded tab. */
const restoredStore = (tabId: string) => ({
  listRows: async (): Promise<StoredTabRow[]> => [
    {
      tab_id: tabId,
      owner_kind: 'issue',
      owner_ref: 'PAN-1',
      profile_id: 'default',
      url: 'https://shop.example/cart',
      title: 'Cart',
      history_json: null,
      scroll_json: null,
      viewport_json: '{"width":1280,"height":800}',
      hidden: 0,
      opener_tab_id: null,
      position: 0,
      created_at: 0,
      updated_at: 0,
    },
  ],
  insert: async () => {},
  update: async () => {},
  remove: async () => {},
});

const input = (over: Partial<BrowserNoteCreate> = {}): BrowserNoteCreate => ({
  comment: 'Make it wider',
  intent: 'change',
  priority: 'suggestion',
  selection: ['el_1'],
  regionIds: [],
  imageIds: [],
  ...over,
});

describe('notes service (PAN-6040 WI-15)', () => {
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6040-notes-'));
    process.env.OVERDECK_HOME = home;
    closeOverdeckDatabase();
  });

  afterEach(async () => {
    await stopServerBrowser();
    closeOverdeckDatabase();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('creates a note with element contexts, a crop, its anchors marked and the selection cleared', async () => {
    const { tab, overlayCalls } = fakeTab();
    const note = await createNote(tab, input(), null, deps());
    expect(note).toMatchObject({
      kind: 'elements',
      comment: 'Make it wider',
      elements: [{ label: 'button#pay', context: { selector: '#el_1' } }],
      screenshot: { width: 40, height: 30 },
      screenshotFailed: false,
    });
    expect(statSync(note.screenshot!.path).size).toBe(PNG.length);
    expect((await listNotes('tab-1')).map((stored) => stored.id)).toEqual([note.id]);
    expect(overlayCalls).toEqual([`markNoted("${note.id}",["el_1"],[])`, 'clear()']);
  });

  it('refuses the 21st note on one page while a note on another page succeeds', async () => {
    for (let index = 0; index < 20; index += 1) {
      const { tab } = fakeTab();
      await createNote(tab, input({ comment: `note ${index}` }), null, deps());
    }
    const { tab } = fakeTab();
    await expect(createNote(tab, input(), null, deps())).rejects.toBeInstanceOf(NotesFullError);
    const { tab: other } = fakeTab('https://shop.example/second');
    await expect(createNote(other, input(), null, deps())).resolves.toMatchObject({ page: { sanitizedUrl: 'https://shop.example/second' } });
  });

  it('carries the requested style changes with the captured selector', async () => {
    const { tab } = fakeTab();
    const note = await createNote(tab, input(), null, deps());
    expect(note.styleChanges).toEqual([{ selector: '#el_1', property: 'margin', previousValue: '0px', value: '12px' }]);
  });

  it('stores a markup PNG instead of a crop, as a markup note', async () => {
    const { tab } = fakeTab();
    let cropped = false;
    const note = await createNote(tab, input({ selection: [] }), PNG, deps({ cropSelection: async () => ((cropped = true), null) }));
    expect(note.kind).toBe('markup');
    expect(note.screenshot).toMatchObject({ width: 40, height: 30, bytes: PNG.length });
    expect(cropped).toBe(false);
  });

  it('keeps the note with screenshotFailed when the crop fails', async () => {
    const { tab } = fakeTab();
    const note = await createNote(tab, input(), null, deps({ cropSelection: async () => { throw new DesignScreenshotError({ detail: 'busy' }); } }));
    expect(note).toMatchObject({ screenshot: null, screenshotFailed: true });
  });

  it('records regions and attaches uploaded images', async () => {
    const { tab } = fakeTab();
    const image = await addNoteImage('tab-1', new Uint8Array([1, 2, 3]), 'paste.png', 'image/png');
    const note = await createNote(tab, input({ selection: [], regionIds: ['rg_1'], imageIds: [image.id, 'unknown'] }), null, deps());
    expect(note).toMatchObject({ kind: 'region', regions: [{ x: 5, y: 6, width: 70, height: 80 }], images: [image] });
  });

  it('refuses while Design Mode is off', async () => {
    const { tab } = fakeTab();
    (tab as { design: unknown }).design = null;
    await expect(createNote(tab, input(), null, deps())).rejects.toBeInstanceOf(DesignInactiveError);
  });

  it('delete unmarks the note in the overlay', async () => {
    const { tab, overlayCalls } = fakeTab();
    const note = await createNote(tab, input(), null, deps());
    overlayCalls.length = 0;
    expect(await deleteTabNote(tab, 'tab-1', note.id)).toBe(true);
    expect(overlayCalls).toEqual([`unmarkNoted("${note.id}")`]);
    expect(await deleteTabNote(tab, 'tab-1', note.id)).toBe(false);
  });

  it('closing the tab removes its notes and files', async () => {
    const { tab } = fakeTab();
    await createNote(tab, input(), null, deps());
    expect(await listNotes('tab-1')).toHaveLength(1);
    await onNotesTabClosed('tab-1');
    expect(await listNotes('tab-1')).toEqual([]);
    expect(existsSync(noteDir('tab-1'))).toBe(false);
  });

  it('closing a tab that is not loaded removes its notes too (review of 79e353c8)', async () => {
    const { tab } = fakeTab();
    await createNote(tab, input(), null, deps());
    // A restart restores tab-1 dormant: it is out of the live map, so the close takes the unloaded path.
    const harness = hostHarness({ deps: { store: restoredStore('tab-1') } });
    const host = await harness.host();
    await Effect.runPromise(host.closeTab('tab-1'));
    await vi.waitFor(async () => {
      expect(await listNotes('tab-1')).toEqual([]);
      expect(existsSync(noteDir('tab-1'))).toBe(false);
    });
    expect(harness.context.pagesOpened).toHaveLength(0);
  });

  it('counts only stored notes of the same page toward the limit', async () => {
    const { tab } = fakeTab();
    const note = await createNote(tab, input(), null, deps());
    await insertNote({ ...note, id: 'other-page', page: pageFor('https://shop.example/elsewhere') });
    expect((await listNotes('tab-1')).length).toBe(2);
  });
});
