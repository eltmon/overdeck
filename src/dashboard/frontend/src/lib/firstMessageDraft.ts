/**
 * PAN-7493 (FR-3): the unsent first message of the project page box and the New
 * conversation dialog. Its text is the editor's saved draft (`composerDraft`);
 * this module keeps its files, which `composerStore` holds only in memory.
 *
 * `overdeck:draft-files:<draftKey>` names the draft folder on the server and the
 * finished uploads in it. The server keeps that folder for 24 hours.
 *
 * - One subscription to the composer store writes the entry, not the component,
 *   so an upload that ends after the box closed is kept too.
 * - A write merges by file id and never replaces the list: Home in its own
 *   window shares the entry but not the store.
 */
import { textInBox } from '../components/chat/uploadsBeforeSend';
import { HOME_DRAFT_KEY_PREFIX } from './attachmentEndpoint';
import type { AttachmentKind } from './attachmentTypes';
import { clearDraft } from './composerDraft';
import {
  getComposerRestoreTarget,
  getConversationAttachments,
  useComposerStore,
  type PendingAttachment,
  type RestoredAttachment,
} from './composerStore';

interface StoredDraftFile {
  id: string;
  name: string;
  type: string;
  kind: AttachmentKind;
  path: string;
}

interface StoredDraft {
  draftId: string;
  files: StoredDraftFile[];
}

export const STORED_COPY_GONE = 'the stored copy is gone. Attach the file again.';

/** Entries that localStorage refused (full or blocked): they last as long as the page. */
const unsaved = new Map<string, StoredDraft>();
/** Per draft: the slice's attachments when the entry was last brought up to date. */
const followed = new Map<string, { draftKey: string; draftId: string; seen: readonly PendingAttachment[] }>();
const restoring = new Map<string, Promise<void>>();
let unsubscribe: (() => void) | null = null;

const storageKey = (draftKey: string) => `overdeck:draft-files:${draftKey}`;
const sliceKey = (draftId: string) => `${HOME_DRAFT_KEY_PREFIX}${draftId}`;

function isStoredFile(value: unknown): value is StoredDraftFile {
  const file = value as Partial<StoredDraftFile> | null;
  return typeof file?.id === 'string' && typeof file.name === 'string' && typeof file.type === 'string'
    && typeof file.path === 'string' && (file.kind === 'image' || file.kind === 'file');
}

function readEntry(draftKey: string): StoredDraft | null {
  const kept = unsaved.get(draftKey);
  if (kept) return kept;
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(draftKey)) ?? 'null') as Partial<StoredDraft> | null;
    if (typeof value?.draftId !== 'string' || !Array.isArray(value.files)) return null;
    return { draftId: value.draftId, files: value.files.filter(isStoredFile) };
  } catch {
    return null;
  }
}

function writeEntry(draftKey: string, entry: StoredDraft | null): void {
  unsaved.delete(draftKey);
  try {
    if (entry) localStorage.setItem(storageKey(draftKey), JSON.stringify(entry));
    else localStorage.removeItem(storageKey(draftKey));
  } catch {
    if (entry) unsaved.set(draftKey, entry);
  }
}

/** Bring every followed draft's entry up to date with what changed in its slice. */
function saveChanges(): void {
  for (const [key, draft] of followed) {
    const now = getConversationAttachments(key);
    const before = draft.seen;
    if (now === before) continue;
    draft.seen = now;
    const uploaded = now.filter((file) => file.serverPath && !before.some((old) => old.id === file.id && old.serverPath));
    const gone = before.filter((old) => !now.some((file) => file.id === old.id));
    if (uploaded.length === 0 && gone.length === 0) continue;
    const entry = readEntry(draft.draftKey);
    // Another draft took the key: the message was sent, here or in another window.
    if (entry && entry.draftId !== draft.draftId) continue;
    const kept = (entry?.files ?? []).filter((file) => !gone.some((old) => old.id === file.id));
    const added = uploaded
      .filter((file) => !kept.some((old) => old.id === file.id))
      .map(({ id, file, kind, serverPath }) => ({ id, name: file.name, type: file.type, kind, path: serverPath! }));
    if (!entry && added.length === 0) continue;
    writeEntry(draft.draftKey, { draftId: draft.draftId, files: [...kept, ...added] });
  }
}

function follow(draftKey: string, draftId: string): void {
  const key = sliceKey(draftId);
  if (!followed.has(key)) followed.set(key, { draftKey, draftId, seen: getConversationAttachments(key) });
  unsubscribe ??= useComposerStore.subscribe(saveChanges);
}

/** The draft's id, made on first use. From then on this page keeps its finished uploads. */
export function draftIdFor(draftKey: string): string {
  let entry = readEntry(draftKey);
  if (!entry) {
    entry = { draftId: crypto.randomUUID(), files: [] };
    writeEntry(draftKey, entry);
  }
  follow(draftKey, entry.draftId);
  return entry.draftId;
}

function filesToRestore(entry: StoredDraft | null): StoredDraftFile[] {
  if (!entry) return [];
  const shown = getConversationAttachments(sliceKey(entry.draftId));
  return entry.files.filter((file) => !shown.some((attachment) => attachment.id === file.id));
}

/** True when `restoreDraftFiles` has something to load. */
export function hasFilesToRestore(draftKey: string): boolean {
  return filesToRestore(readEntry(draftKey)).length > 0;
}

async function loadStoredFile(draftId: string, { id, name, type, kind, path }: StoredDraftFile): Promise<RestoredAttachment> {
  try {
    const basename = path.slice(path.lastIndexOf('/') + 1);
    const res = await fetch(`/api/conversations/draft-${draftId}/attachments/${encodeURIComponent(basename)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { id, kind, file: new File([await res.blob()], name, { type }), serverPath: path, error: null };
  } catch {
    return { id, kind, file: new File([], name, { type }), serverPath: null, error: STORED_COPY_GONE, retryable: false };
  }
}

/** Puts the stored files back into the box after a reload. A file that can't be loaded comes back as a failed card. */
export function restoreDraftFiles(draftKey: string): Promise<void> {
  const running = restoring.get(draftKey);
  if (running) return running;
  const entry = readEntry(draftKey);
  const files = filesToRestore(entry);
  if (!entry || files.length === 0) return Promise.resolve();
  follow(draftKey, entry.draftId);
  const run = (async () => {
    const loaded = await Promise.all(files.map((file) => loadStoredFile(entry.draftId, file)));
    // A file removed, or a draft forgotten, in the meantime stays away.
    const current = readEntry(draftKey);
    const wanted = current?.draftId === entry.draftId ? loaded.filter(({ id }) => current.files.some((file) => file.id === id)) : [];
    useComposerStore.getState().restoreAttachments(sliceKey(entry.draftId), wanted);
  })().finally(() => restoring.delete(draftKey));
  restoring.set(draftKey, run);
  return run;
}

/** Text, a stored file, or a file in the box. Reads the open editor, which saves its text 300 ms late. */
export function hasFirstMessageDraft(draftKey: string): boolean {
  if (textInBox(draftKey) !== '') return true;
  const entry = readEntry(draftKey);
  return entry !== null && (entry.files.length > 0 || getConversationAttachments(sliceKey(entry.draftId)).length > 0);
}

/** An open editor saves its last text again when it unmounts, so it is emptied before the saved draft. */
export function forgetDraftText(draftKey: string): void {
  getComposerRestoreTarget(draftKey)?.clear();
  clearDraft(draftKey);
}

/** The message was sent, or another one takes its place: forget the text and the files. */
export function forgetFirstMessageDraft(draftKey: string): void {
  forgetDraftText(draftKey);
  const entry = readEntry(draftKey);
  writeEntry(draftKey, null);
  if (entry) useComposerStore.getState().consumeAttachments(sliceKey(entry.draftId));
}

/** Test only: forgets what this page holds in memory, not what is stored, as a reload does. */
export function resetFirstMessageDrafts(): void {
  unsubscribe?.();
  unsubscribe = null;
  followed.clear();
  restoring.clear();
  unsaved.clear();
}
