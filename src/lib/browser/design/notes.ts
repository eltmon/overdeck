/**
 * Design Mode's notes on the host (PAN-6040, WI-15, FR-5, FR-8, FR-9, PRD §5.4 "notes.ts").
 *
 * `createNote` turns the current selection into a note: it refuses when Design Mode is off or the
 * page already has 20 notes, captures each element's context (element-capture.ts), takes the
 * requested style changes with the captured selector, stores Draw's PNG or else the selection crop
 * (a failed crop keeps the note with `screenshotFailed`), inserts the note, marks its anchors in the
 * overlay and clears the selection, which restores the style changes in the page. Pasted images
 * are stored on upload (`addNoteImage`) and attached by id. Notes live in note-store.ts.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

import { BROWSER_DESIGN_LIMITS, type BrowserGrabPage, type BrowserNote, type BrowserNoteCreate, type BrowserNoteImage } from '@overdeck/contracts';
import { Schema } from 'effect';

import type { ServerTab } from '../host-types.js';
import { callOverlay } from './design-session.js';
import { captureElements, DesignSelectionGoneError } from './element-capture.js';
import { clampGrabPayload } from './grab-payload.js';
import { countNotesOnPage, deleteNote, deleteTabNotes, insertNote, listNotes, noteDir, noteScreenshotPath, saveNoteImage } from './note-store.js';
import { cropSelection, DesignScreenshotError, pngSize, type DesignScreenshot } from './screenshot.js';

export class DesignInactiveError extends Schema.TaggedErrorClass<DesignInactiveError>()('DesignInactiveError', {}) {
  override get message() {
    return 'Design Mode is not on for this tab.';
  }
}

export class NotesFullError extends Schema.TaggedErrorClass<NotesFullError>()('NotesFullError', {}) {
  override get message() {
    return 'This page already has 20 notes.';
  }
}

/** How a note reads the page and its targets; tests replace them. */
export interface NotesDeps {
  readonly captureElements: typeof captureElements;
  readonly cropSelection: typeof cropSelection;
  readonly readPage: (tab: ServerTab) => Promise<BrowserGrabPage>;
  readonly now: () => Date;
}

const PAGE_EXPRESSION =
  '({ sanitizedUrl: location.href, title: document.title, viewportWidth: innerWidth, viewportHeight: innerHeight, scrollX, scrollY, devicePixelRatio, capturedAt: new Date().toISOString() })';

/** The page a note belongs to, read in the overlay's world and sanitized like a grab. */
async function readPage(tab: ServerTab): Promise<BrowserGrabPage> {
  const contextId = tab.design?.contextId;
  const result = await tab.cdp.send('Runtime.evaluate', {
    expression: PAGE_EXPRESSION,
    ...(contextId === undefined ? {} : { contextId }),
    returnByValue: true,
  });
  const payload = clampGrabPayload({ page: result.result?.value ?? {}, target: {} }, tab.page.url());
  if (!payload) throw new DesignInactiveError();
  return payload.page;
}

export const defaultNotesDeps: NotesDeps = { captureElements, cropSelection, readPage, now: () => new Date() };

/** Images uploaded for notes still being written, by tab and id. */
const pendingImages = new Map<string, BrowserNoteImage>();
const imageKey = (tabId: string, imageId: string) => `${tabId}\u0000${imageId}`;

/** Stores a pasted image for a note being written (POST …/note-images). */
export async function addNoteImage(tabId: string, bytes: Uint8Array, name: string, mimeType: string): Promise<BrowserNoteImage> {
  const image = await saveNoteImage(tabId, bytes, name, mimeType);
  pendingImages.set(imageKey(tabId, image.id), image);
  return image;
}

async function writeScreenshot(tabId: string, noteId: string, shot: DesignScreenshot): Promise<NonNullable<BrowserNote['screenshot']>> {
  await mkdir(noteDir(tabId), { recursive: true });
  const path = noteScreenshotPath(tabId, noteId);
  await writeFile(path, shot.png);
  return { path, width: Math.max(1, shot.width), height: Math.max(1, shot.height), bytes: shot.bytes };
}

/** Adds a note from the current selection; `markupPng` is Draw's composed PNG (FR-11). */
export async function createNote(
  tab: ServerTab,
  input: BrowserNoteCreate,
  markupPng: Buffer | null = null,
  deps: NotesDeps = defaultNotesDeps,
): Promise<BrowserNote> {
  const session = tab.design;
  if (!session?.active) throw new DesignInactiveError();
  const page = await deps.readPage(tab);
  if ((await countNotesOnPage(tab.tabId, page.sanitizedUrl)) >= BROWSER_DESIGN_LIMITS.notesMaxPerPage) throw new NotesFullError();

  const payloads = input.selection.length > 0 ? await deps.captureElements(tab, input.selection) : [];
  const regions = input.regionIds.map((id) => {
    const region = session.state.regions.find((candidate) => candidate.id === id);
    if (!region) throw new DesignSelectionGoneError({ id });
    return region.rect;
  });
  const selector = payloads[0]?.target.selector ?? null;
  const styleChanges = session.state.styleChanges.map((change) => ({ selector, ...change }));
  const labels = new Map(session.state.selection.map((target) => [target.id, target.label]));

  const id = randomUUID();
  let screenshot: BrowserNote['screenshot'] = null;
  let screenshotFailed = false;
  if (markupPng) {
    screenshot = await writeScreenshot(tab.tabId, id, { png: markupPng, ...pngSize(markupPng), bytes: markupPng.length });
  } else {
    try {
      const shot = await deps.cropSelection(tab, input.selection, input.regionIds);
      if (shot) screenshot = await writeScreenshot(tab.tabId, id, shot);
    } catch (error) {
      if (!(error instanceof DesignScreenshotError)) throw error;
      screenshotFailed = true;
    }
  }

  const images = input.imageIds.flatMap((imageId) => {
    const image = pendingImages.get(imageKey(tab.tabId, imageId));
    if (!image) return [];
    pendingImages.delete(imageKey(tab.tabId, imageId));
    return [image];
  });

  const note: BrowserNote = {
    id,
    tabId: tab.tabId,
    kind: markupPng ? 'markup' : payloads.length > 0 ? 'elements' : 'region',
    page,
    comment: input.comment,
    intent: input.intent,
    priority: input.priority,
    elements: payloads.map((payload, index) => ({
      label: (labels.get(input.selection[index] ?? '') ?? payload.target.tagName).slice(0, BROWSER_DESIGN_LIMITS.labelMaxLength),
      context: payload.target,
    })),
    regions,
    styleChanges,
    screenshot,
    screenshotFailed,
    images,
    createdAt: deps.now().toISOString(),
  };
  await insertNote(note);
  await callOverlay(tab, 'markNoted', id, input.selection, input.regionIds).catch(() => undefined);
  // The note holds the requested style changes; clearing restores the page.
  await callOverlay(tab, 'clear').catch(() => undefined);
  return note;
}

/** Deletes one note and takes its pin off the page. Answers whether it existed. */
export async function deleteTabNote(tab: ServerTab | undefined, tabId: string, noteId: string): Promise<boolean> {
  const deleted = await deleteNote(tabId, noteId);
  if (deleted && tab?.design?.active) await callOverlay(tab, 'unmarkNoted', noteId).catch(() => undefined);
  return deleted;
}

/** Deletes every note of the tab (the tray's Clear) and takes their pins off the page. */
export async function clearTabNotes(tab: ServerTab | undefined, tabId: string): Promise<void> {
  for (const note of await listNotes(tabId)) await deleteTabNote(tab, tabId, note.id);
}

/**
 * The tab closed: its notes, their files and its pending images go with it (FR-9). Every close path
 * calls this, live or not; a page that only went away (crash, free, restart) keeps its notes.
 */
export async function onNotesTabClosed(tabId: string): Promise<void> {
  for (const key of pendingImages.keys()) if (key.startsWith(`${tabId}\u0000`)) pendingImages.delete(key);
  await deleteTabNotes(tabId);
}
