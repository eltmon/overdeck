/**
 * Copies the files of a chat message to where a conversation or an agent reads them (PAN-7891 WI-2). A file
 * leaves the protected folder of `chat-files.ts` only here, when its message is delivered.
 *
 * - *New conversation:* a draft folder of its own, as Home's composer uses. The create door moves it into the
 *   conversation's folder and names the paths.
 * - *Existing conversation:* its attachment folder, and one `@<path>` line for each file. The lines go after
 *   the message, because the message door reads a composer command at its start.
 * - *Agent:* `<OVERDECK_HOME>/chat-files-sent/<uuid>/`, kept 30 days, and plain paths. An agent on another
 *   machine cannot read them, so it gets none.
 *
 * The caller delivers, and calls `undo` when the message did not arrive.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { isRemoteAgent } from '../../../lib/browser/design/note-delivery.js';
import { draftAttachmentDirName } from '../../../lib/overdeck/conversation-drafts.js';
import { setForeignMessageFiles } from '../../../lib/overdeck/foreign-message-records.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import type { ChatFiles, ChatFileSet, KeptChatFile, LeftChatFile } from './chat-files.js';
import { cleanupConversationAttachments } from './conversation-attachments.js';

/** Copies for agents older than this are deleted before the next one is made. */
export const SENT_FILES_KEPT_MS = 30 * 24 * 3_600_000;

export interface ChatFileCopies {
  /** The files that were copied. One that could not be is in `left`. */
  readonly set: ChatFileSet;
  /** Stands below the message; empty without files, and for a new conversation. */
  readonly below: string;
  /** What the create door needs; empty for an existing conversation or an agent. */
  readonly draft: { readonly draftId?: string; readonly attachments?: readonly string[] };
  /** The message did not arrive: nobody needs the copies. */
  undo(): Promise<void>;
}

type FileSource = Pick<ChatFiles, 'read'>;

export interface ChatFileDoors {
  toNewConversation(files: FileSource, key: string, set: ChatFileSet): Promise<ChatFileCopies>;
  toConversation(files: FileSource, key: string, set: ChatFileSet, name: string): Promise<ChatFileCopies>;
  toAgent(files: FileSource, key: string, set: ChatFileSet, agentId: string): Promise<ChatFileCopies>;
}

const nothingToUndo = async (): Promise<void> => undefined;
const noCopies = (set: ChatFileSet): ChatFileCopies => ({ set, below: '', draft: {}, undo: nothingToUndo });

export function sentFilesRoot(): string {
  return join(getOverdeckHome(), 'chat-files-sent');
}

/** Copies each kept file with `write`, which answers the path, or null when the file was refused. */
async function copyEach(files: FileSource, key: string, set: ChatFileSet, write: (file: KeptChatFile, bytes: Buffer) => Promise<string | null>): Promise<{ readonly set: ChatFileSet; readonly paths: readonly string[] }> {
  const kept: KeptChatFile[] = [];
  const left: LeftChatFile[] = [...set.left];
  const paths: string[] = [];
  for (const file of set.kept) {
    const bytes = await files.read(key, file.n);
    const path = bytes === null ? null : await write(file, bytes).catch(() => null);
    if (path === null) {
      left.push({ name: file.name, why: 'not_loaded' });
    } else {
      kept.push(file);
      paths.push(path);
    }
  }
  return { set: { kept, left }, paths };
}

/** Into the attachment folder `folder`, through the check and the names of the composer's upload. */
async function storeIn(folder: string): Promise<(file: KeptChatFile, bytes: Buffer) => Promise<string | null>> {
  // Loaded when used: the message door brings in the whole delivery path.
  const [{ storeAttachmentUpload }, { decodeDoorResponse }] = await Promise.all([
    import('../../../lib/overdeck/conversation-message.js'),
    import('../../../lib/overdeck/scheduled-message-delivery.js'),
  ]);
  return async ({ name, type }, bytes) => {
    const { path } = decodeDoorResponse(await storeAttachmentUpload(folder, name, bytes, type)).body as { readonly path?: unknown };
    return typeof path === 'string' ? path : null;
  };
}

async function deleteOldSent(now: number): Promise<void> {
  const root = sentFilesRoot();
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const folder = join(root, name);
    const info = await stat(folder).catch(() => null);
    if (info !== null && now - info.mtimeMs > SENT_FILES_KEPT_MS) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The name of a copy: its number keeps two equal names apart, and nothing in it can lead out of the folder. */
function fileNameOf({ n, name }: KeptChatFile): string {
  const extension = extname(name).toLowerCase();
  const base = name.slice(0, name.length - extension.length).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48);
  return `${n}${base === '' ? '' : `-${base}`}${/^\.[a-z0-9]+$/.test(extension) ? extension : ''}`;
}

export function chatFileDoors({ isRemote = isRemoteAgent, now = Date.now }: { readonly isRemote?: (agentId: string) => Promise<boolean>; readonly now?: () => number } = {}): ChatFileDoors {
  return {
    async toNewConversation(files, key, set) {
      if (set.kept.length === 0) return noCopies(set);
      const draftId = randomUUID();
      const folder = draftAttachmentDirName(draftId);
      const { set: copied, paths } = await copyEach(files, key, set, await storeIn(folder));
      const undo = (): Promise<void> => cleanupConversationAttachments(folder).catch(() => undefined);
      return { set: copied, below: '', draft: paths.length === 0 ? {} : { draftId, attachments: paths }, undo };
    },
    async toConversation(files, key, set, name) {
      if (set.kept.length === 0) return noCopies(set);
      const { set: copied, paths } = await copyEach(files, key, set, await storeIn(name));
      return {
        set: copied,
        below: paths.map((path) => `\n@${path}`).join(''),
        draft: {},
        async undo() {
          for (const path of paths) await rm(path, { force: true }).catch(() => undefined);
        },
      };
    },
    async toAgent(files, key, set, agentId) {
      if (set.kept.length === 0) return noCopies(set);
      if (await isRemote(agentId)) return noCopies({ kept: [], left: [...set.left, ...set.kept.map(({ name }) => ({ name, why: 'remote' as const }))] });
      await deleteOldSent(now());
      const folder = join(sentFilesRoot(), randomUUID());
      const { set: copied, paths } = await copyEach(files, key, set, async (file, bytes) => {
        const path = join(folder, fileNameOf(file));
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writeFile(path, bytes, { mode: 0o600 });
        return path;
      });
      return {
        set: copied,
        below: paths.length === 0 ? '' : `\n\nThe files are on this machine:\n${paths.map((path) => `- ${path}`).join('\n')}`,
        draft: {},
        undo: () => rm(folder, { recursive: true, force: true }).catch(() => undefined),
      };
    },
  };
}

/** The set after the door answered: a door that dropped the pictures says so with `imagesDropped`. */
export function afterDoor({ kept, left }: ChatFileSet, answer: unknown): ChatFileSet {
  const { imagesDropped } = (answer ?? {}) as { readonly imagesDropped?: unknown };
  if (typeof imagesDropped !== 'number' || imagesDropped === 0) return { kept, left };
  const isPicture = ({ type }: KeptChatFile): boolean => type.startsWith('image/');
  return {
    kept: kept.filter((file) => !isPicture(file)),
    left: [...left, ...kept.filter(isPicture).map(({ name }) => ({ name, why: 'no_images' as const }))],
  };
}

/**
 * Corrects what "Decided" says of the files of an approved message, once its delivery knows (PAN-7966). The
 * message has arrived by then, so a write that fails is not thrown: false.
 */
export function noteFiles(entryId: string, { kept, left }: ChatFileSet): boolean {
  try {
    setForeignMessageFiles(entryId, { kept: kept.map(({ name }) => name), left: left.map(({ name, why }) => ({ name, why })) });
    return true;
  } catch {
    return false;
  }
}
