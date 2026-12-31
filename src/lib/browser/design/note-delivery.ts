/**
 * Prepares Design Mode notes for delivery (PAN-6041, PRD D-1 and §5.2). Deleting a delivered note
 * deletes its screenshot (`note-store.ts` `deleteNote`), so a message must never point at
 * `browser/notes/<tabId>/`. This module copies each note's screenshot and pasted images to the
 * send target's durable folder and returns the notes with the copied paths:
 *
 *   - a conversation: its attachment folder, so the message route's `hasConversationAttachment`
 *     check accepts the `@` paths;
 *   - a draft (a new conversation): `conversation-attachments/draft-<draftId>/`, which
 *     `prepareFirstMessage` moves into the new conversation;
 *   - a local issue agent: `~/.overdeck/browser/sent/<uuid>/`, kept 30 days;
 *   - a remote agent: nothing; it gets text only, with a warning.
 *
 * The route builds `NoteDeliveryDeps`, so `src/lib/browser` never imports `src/dashboard/server`.
 * Every file operation uses `fs/promises` (NFR-1).
 */
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';

import {
  BROWSER_NOTES_MAX_FILES,
  type BrowserNote,
  type BrowserNoteImage,
  type BrowserNotesPrepared,
  type BrowserNotesPrepareRequest,
} from '@overdeck/contracts';
import { Schema } from 'effect';

import { getAgentDir } from '../../agents/agent-state-read.js';
import { isValidDraftId } from '../../overdeck/conversation-drafts.js';
import { getOverdeckHome } from '../../paths.js';
import { forwardSlashes } from '../../projects/path-containment.js';
import { NOTE_IMAGE_EXTENSIONS } from './note-store.js';

/** Copies in `~/.overdeck/browser/sent/` older than this are deleted before the next agent send. */
export const SENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/;

export interface NoteDeliveryDeps {
  readonly listNotes: (tabId: string) => Promise<BrowserNote[]>;
  readonly conversationExists: (name: string) => boolean;
  readonly agentExists: (agentId: string) => boolean;
  readonly conversationAttachmentDir: (name: string) => Promise<string>;
  readonly draftAttachmentDir: (draftId: string) => Promise<string>;
  readonly isRemoteAgent: (agentId: string) => Promise<boolean>;
  readonly now: () => number;
}

/** None of the requested notes exist on the tab any more (409 `notes_gone`). */
export class NotesGoneError extends Schema.TaggedError<NotesGoneError>()('NotesGoneError', {}) {
  override get message() {
    return 'These notes are gone from the tab.';
  }
}

/** The notes carry more files than one message can (409 `too_many_files`). */
export class TooManyNoteFilesError extends Schema.TaggedError<TooManyNoteFilesError>()('TooManyNoteFilesError', {
  count: Schema.Number,
}) {
  override get message() {
    return `These notes carry ${this.count} files; one message can carry ${BROWSER_NOTES_MAX_FILES}. Send fewer notes at a time.`;
  }
}

/** The send target is unknown (404) or malformed (400 `bad_request`). */
export class DeliveryTargetNotFoundError extends Schema.TaggedError<DeliveryTargetNotFoundError>()('DeliveryTargetNotFoundError', {
  code: Schema.Literals(['conversation_not_found', 'agent_not_found', 'bad_request']),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** A remote agent (Fly VM) cannot read files on this machine: its `remote-state.json` names its VM. */
export async function isRemoteAgent(agentId: string): Promise<boolean> {
  try {
    const state = JSON.parse(await readFile(join(getAgentDir(agentId), 'remote-state.json'), 'utf-8')) as {
      location?: unknown;
      vmName?: unknown;
    };
    return state.location === 'remote' && Boolean(state.vmName);
  } catch {
    return false;
  }
}

/** `~/.overdeck/browser/sent`: copies for local issue agents. */
export function sentNotesRoot(): string {
  return join(getOverdeckHome(), 'browser', 'sent');
}

/** Deletes `sent/` folders whose mtime is older than {@link SENT_RETENTION_MS}. */
async function pruneSentFolders(now: number): Promise<void> {
  const root = sentNotesRoot();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const info = await stat(dir).catch(() => null);
    if (info && now - info.mtimeMs > SENT_RETENTION_MS) await rm(dir, { recursive: true, force: true });
  }
}

/** Copies `source` to `target`; answers false when the source is missing. */
async function copyIfPresent(source: string, target: string): Promise<boolean> {
  try {
    await copyFile(source, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function validateTarget(target: BrowserNotesPrepareRequest['target'], deps: NoteDeliveryDeps): Promise<void> {
  if (target.kind === 'conversation') {
    if (!deps.conversationExists(target.name)) {
      throw new DeliveryTargetNotFoundError({ code: 'conversation_not_found', detail: `Conversation ${target.name} was not found.` });
    }
    return;
  }
  if (target.kind === 'draft') {
    if (!isValidDraftId(target.draftId)) {
      throw new DeliveryTargetNotFoundError({ code: 'bad_request', detail: 'draftId must be a draft UUID.' });
    }
    return;
  }
  if (!AGENT_ID.test(target.agentId) || target.agentId.includes('..')) {
    throw new DeliveryTargetNotFoundError({ code: 'bad_request', detail: 'agentId is not a valid agent id.' });
  }
  if (!deps.agentExists(target.agentId)) {
    throw new DeliveryTargetNotFoundError({ code: 'agent_not_found', detail: `Agent ${target.agentId} was not found.` });
  }
}

/** Copies the notes' files into `dir` and rewrites their paths; missing sources become warnings. */
async function copyNoteFiles(
  notes: readonly BrowserNote[],
  dir: string,
  warnings: string[],
): Promise<{ notes: BrowserNote[]; copied: string[] }> {
  const copied: string[] = [];
  const result: BrowserNote[] = [];
  for (const [index, note] of notes.entries()) {
    let screenshot = note.screenshot;
    if (screenshot) {
      const target = forwardSlashes(join(dir, `${randomUUID()}.png`));
      if (await copyIfPresent(screenshot.path, target)) {
        screenshot = { ...screenshot, path: target };
        copied.push(target);
      } else {
        screenshot = null;
        warnings.push(`The screenshot of note ${index + 1} is missing.`);
      }
    }
    const images: BrowserNoteImage[] = [];
    for (const image of note.images) {
      const target = forwardSlashes(join(dir, `${randomUUID()}${NOTE_IMAGE_EXTENSIONS[image.mimeType] ?? extname(image.path)}`));
      if (await copyIfPresent(image.path, target)) {
        images.push({ ...image, path: target });
        copied.push(target);
      } else {
        warnings.push(`An image of note ${index + 1} is missing.`);
      }
    }
    result.push({ ...note, screenshot, images });
  }
  return { notes: result, copied };
}

/** Copies the requested notes' files to the target's folder and returns the notes with the copies. */
export async function prepareNotesForDelivery(
  tabId: string,
  request: BrowserNotesPrepareRequest,
  deps: NoteDeliveryDeps,
): Promise<BrowserNotesPrepared> {
  const byId = new Map((await deps.listNotes(tabId)).map((note) => [note.id, note]));
  const notes: BrowserNote[] = [];
  const missingNoteIds: string[] = [];
  for (const id of request.noteIds) {
    const note = byId.get(id);
    if (note) notes.push(note);
    else missingNoteIds.push(id);
  }
  if (notes.length === 0) throw new NotesGoneError();

  const { target } = request;
  await validateTarget(target, deps);

  const fileCount = notes.reduce((sum, note) => sum + (note.screenshot ? 1 : 0) + note.images.length, 0);
  if (fileCount > BROWSER_NOTES_MAX_FILES) throw new TooManyNoteFilesError({ count: fileCount });

  const warnings: string[] = [];
  if (target.kind === 'agent') {
    if (await deps.isRemoteAgent(target.agentId)) {
      warnings.push(`Screenshots were not sent: ${target.agentId} runs on a remote machine and cannot read files on this one.`);
      return {
        notes: notes.map((note) => ({ ...note, screenshot: null, images: [] })),
        missingNoteIds,
        attachmentPaths: [],
        warnings,
      };
    }
    await pruneSentFolders(deps.now());
    const dir = join(sentNotesRoot(), randomUUID());
    await mkdir(dir, { recursive: true });
    const copies = await copyNoteFiles(notes, dir, warnings);
    return { notes: copies.notes, missingNoteIds, attachmentPaths: [], warnings };
  }

  const dir = target.kind === 'conversation'
    ? await deps.conversationAttachmentDir(target.name)
    : await deps.draftAttachmentDir(target.draftId);
  const copies = await copyNoteFiles(notes, dir, warnings);
  return { notes: copies.notes, missingNoteIds, attachmentPaths: copies.copied, warnings };
}
