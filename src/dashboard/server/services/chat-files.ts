/**
 * The files of chat messages on this machine (PAN-7891 WI-2): loaded once, checked, and kept until they are
 * delivered or nobody may have them.
 *
 * - A set is one folder, `<OVERDECK_HOME>/chat-files/<key>/`, with `set.json` and one file for each kept
 *   file, named by its number in the message. It is written beside and renamed when it is complete, so a
 *   restart in the middle leaves no half set. Folders are 0700 and files 0600, and an isolated agent never
 *   reads the root (`OVERDECK_HOME_SECRET_ENTRIES`).
 * - The key is made of the event, so the approval gate, the ties and the threads mean the same set. Two
 *   calls for one key share one load, and a complete set is never loaded again.
 * - Files load one after the other. What cannot be kept is an entry of `left` with its reason, never an
 *   exception. A loader throws `ChatFileTryLater` when the service asks for time.
 * - The kinds and the size are the composer's (`validateUploadPayload`). Only a file that goes out as a download link
 *   (`link`, PAN-8329) may be of any kind, and then it has no kind that a page would show.
 *
 * Nothing here opens, runs or logs a file.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { CHAT_FILE_LIMITS, type ChatFileFacts, type ChatFileRef, type ChatFileWhy, type MessageService, UNNAMED_FILE } from '@overdeck/contracts';

import { getOverdeckHome } from '../../../lib/paths.js';

export const CHAT_FILES_DIRNAME = 'chat-files';
/** 7 days to approve, 1 for a conversation that is busy, 1 spare. */
export const CHAT_FILES_KEPT_MS = 9 * 24 * 3_600_000;
/** A folder that is still being written after this long belongs to a process that is gone. */
const UNFINISHED_KEPT_MS = 3_600_000;
export const LOAD_MAX_TRIES = 3;
/** How long the files of one message may wait in all when the service asks for time. */
export const LOAD_PATIENCE_MS = 2 * 60_000;
/** How many files of one message are listed. The ones after the tenth are all left out. */
const LISTED_MAX = 40;

export interface KeptChatFile {
  /** Its number in the message, from 1. */
  readonly n: number;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  /** It goes out as a download link: `text` can be read, `binary` cannot. Absent in Google Chat: it goes out as text. */
  readonly link?: 'text' | 'binary';
  /** For a file of this computer: where it was, and the checksum of the bytes that were kept (PAN-8410). */
  readonly source?: ChatFileSource;
}

export interface ChatFileSource {
  readonly path: string;
  readonly sha256: string;
}

export interface LeftChatFile {
  readonly name: string;
  readonly why: ChatFileWhy;
}

/** The files of one message: the ones on this machine, and the ones that are not passed on. */
export interface ChatFileSet {
  readonly kept: readonly KeptChatFile[];
  readonly left: readonly LeftChatFile[];
}

export const NO_CHAT_FILES: ChatFileSet = { kept: [], left: [] };

/** `name` and `type` count only when the ref has none. With `link` the file is kept whatever its kind is. */
export type ChatFileLoader = (ref: ChatFileRef) => Promise<{ readonly bytes: Buffer; readonly name?: string; readonly type?: string; readonly link?: KeptChatFile['link']; readonly source?: ChatFileSource } | { readonly why: ChatFileWhy }>;

/** The service asks for time before it gives the file. */
export class ChatFileTryLater extends Error {
  constructor(readonly retryAfterSeconds: number | null) {
    super('the file can be loaded later');
    this.name = 'ChatFileTryLater';
  }
}

/** One event, one set. */
export function chatFileKey(provider: MessageService, installationId: string, eventId: string): string {
  return createHash('sha256').update(JSON.stringify([provider, installationId, eventId])).digest('hex');
}

/** Every file of the message as a ref: one that the service only counted cannot be loaded. Empty when it named none. */
export function chatFileRefs({ files = 0, fileRefs = [] }: ChatFileFacts): readonly ChatFileRef[] {
  if (fileRefs.length === 0) return [];
  const unknown = Math.max(0, Math.min(files, LISTED_MAX) - fileRefs.length);
  return [...fileRefs, ...Array.from({ length: unknown }, (): ChatFileRef => ({ name: null, type: null, size: null, ref: null }))];
}

const canLoad = ({ ref, why }: ChatFileRef): boolean => ref !== null && why === undefined;

/** At least one file of the message can be loaded, so a message without words asks for something. */
export function hasLoadableFile({ fileRefs = [] }: ChatFileFacts): boolean {
  return fileRefs.some(canLoad);
}

/** Every file left out for the same reason; one that is in Google Drive or not in Slack keeps its own. */
export function allLeft(refs: readonly ChatFileRef[], why: ChatFileWhy): ChatFileSet {
  return { kept: [], left: refs.map((ref) => ({ name: ref.name ?? UNNAMED_FILE, why: ref.why ?? why })) };
}

/** The first `max` files; a bot takes fewer than a chat gives. */
export function firstFiles({ kept, left }: ChatFileSet, max: number): ChatFileSet {
  return { kept: kept.slice(0, max), left: [...left, ...kept.slice(max).map(({ name }) => ({ name, why: 'too_many_for_bot' as const }))] };
}

/** For a kind without an extension in the name. The composer's check reads the extension. */
const EXTENSION_OF: Readonly<Record<string, string>> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf',
  'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'text/tab-separated-values': '.tsv', 'text/html': '.html', 'text/css': '.css',
  'text/xml': '.xml', 'application/xml': '.xml', 'application/json': '.json', 'application/yaml': '.yaml', 'text/yaml': '.yaml',
};
const PICTURE_OF: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
const UNKNOWN_TYPE = 'application/octet-stream';

/** The name and kind that the composer would see. A service can leave out either. */
function described(name: string | null, type: string | null): { readonly name: string; readonly type: string } {
  const extension = name === null ? '' : extname(name).toLowerCase();
  const known = type === null || type === UNKNOWN_TYPE ? (PICTURE_OF[extension] ?? UNKNOWN_TYPE) : type;
  // A picture is stored by its kind, so its name has to say the same.
  const isNamed = extension !== '' && (!known.startsWith('image/') || PICTURE_OF[extension] === known);
  return { name: isNamed ? name! : `${name ?? 'file'}${EXTENSION_OF[known] ?? ''}`, type: known };
}

/** Null when the composer would take it. */
export type ChatFileCheck = (name: string, type: string, bytes: Buffer) => Promise<unknown>;

/** Loaded when used: the message door brings in the whole delivery path. */
const checkLikeComposer: ChatFileCheck = async (name, type, bytes) =>
  (await import('../../../lib/overdeck/conversation-message.js')).validateUploadPayload(name, type, bytes);

export interface ChatFilesDeps {
  root(): string;
  readonly check: ChatFileCheck;
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface Load {
  readonly result: Promise<ChatFileSet>;
  /** `forget` came while it ran: nothing is stored. */
  cancelled: boolean;
}

const KEY = /^[0-9a-f]{64}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A wrong source is dropped, and its file stays. */
function keptOf({ source, ...file }: KeptChatFile): KeptChatFile {
  return isObject(source) && typeof source['path'] === 'string' && typeof source['sha256'] === 'string' ? { ...file, source: { path: source['path'], sha256: source['sha256'] } } : file;
}

/** What `set.json` holds; null when this module did not write it. */
function setOf(value: unknown): ChatFileSet | null {
  if (!isObject(value) || !Array.isArray(value['kept']) || !Array.isArray(value['left'])) return null;
  const isKept = (file: unknown): boolean => isObject(file) && Number.isInteger(file['n']) && typeof file['name'] === 'string' && typeof file['type'] === 'string' && typeof file['size'] === 'number';
  const isLeft = (file: unknown): boolean => isObject(file) && typeof file['name'] === 'string' && typeof file['why'] === 'string';
  return value['kept'].every(isKept) && value['left'].every(isLeft) ? { kept: (value['kept'] as KeptChatFile[]).map(keptOf), left: value['left'] as LeftChatFile[] } : null;
}

export class ChatFiles {
  private readonly sets = new Map<string, ChatFileSet>();
  private readonly loads = new Map<string, Load>();
  private readonly deps: ChatFilesDeps;

  constructor(deps: Partial<ChatFilesDeps> = {}) {
    this.deps = {
      root: () => join(getOverdeckHome(), CHAT_FILES_DIRNAME),
      check: checkLikeComposer,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...deps,
    };
  }

  /** The set of the message. It is loaded once, however often this is called. Never rejects. */
  load(key: string, refs: readonly ChatFileRef[], loader: ChatFileLoader): Promise<ChatFileSet> {
    const known = this.sets.get(key);
    if (known !== undefined) return Promise.resolve(known);
    const running = this.loads.get(key);
    if (running !== undefined) return running.result;
    const load: { result: Promise<ChatFileSet>; cancelled: boolean } = { result: Promise.resolve(NO_CHAT_FILES), cancelled: false };
    load.result = this.loadSet(key, refs, loader, load)
      .catch(() => allLeft(refs, 'not_loaded'))
      .then((set) => {
        if (!load.cancelled) this.sets.set(key, set);
        this.loads.delete(key);
        return set;
      });
    this.loads.set(key, load);
    return load.result;
  }

  /** The set when it is complete and `load` has seen it in this process, else null. */
  view(key: string): ChatFileSet | null {
    return this.sets.get(key) ?? null;
  }

  /** The bytes of one kept file; null when there is none. */
  async read(key: string, n: number): Promise<Buffer | null> {
    if (!KEY.test(key) || !Number.isInteger(n)) return null;
    return readFile(join(this.deps.root(), key, String(n))).catch(() => null);
  }

  /** Deletes the set, also one that is still loading. */
  async forget(key: string): Promise<void> {
    const running = this.loads.get(key);
    if (running !== undefined) {
      running.cancelled = true;
      await running.result;
    }
    this.sets.delete(key);
    if (KEY.test(key)) await rm(join(this.deps.root(), key), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Deletes what nobody fetched in time, and what a stopped process left half written. */
  async sweep(): Promise<void> {
    const { root, now } = this.deps;
    const names = await readdir(root()).catch(() => [] as string[]);
    for (const name of names) {
      const path = join(root(), name);
      const info = await stat(path).catch(() => null);
      if (info === null || now() - info.mtimeMs <= (KEY.test(name) ? CHAT_FILES_KEPT_MS : UNFINISHED_KEPT_MS)) continue;
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
      this.sets.delete(name);
    }
  }

  // ---- one load ----

  private async loadSet(key: string, refs: readonly ChatFileRef[], loader: ChatFileLoader, load: Load): Promise<ChatFileSet> {
    if (!KEY.test(key)) throw new Error('not a key of a file set');
    const path = join(this.deps.root(), key);
    const stored = await this.stored(path);
    if (stored !== null) return stored;
    // Without a readable `set.json` it is no set, and it would be in the way of the new one.
    await rm(path, { recursive: true, force: true });
    const beside = `${path}.${randomUUID()}`;
    try {
      await mkdir(beside, { recursive: true, mode: 0o700 });
      const set = await this.fill(beside, refs, loader, load);
      if (load.cancelled) return allLeft(refs, 'not_loaded');
      await writeFile(join(beside, 'set.json'), JSON.stringify(set), { mode: 0o600 });
      return await rename(beside, path).then(
        () => set,
        // Another dashboard of this home was faster. Its set is as good.
        async (error: unknown) => {
          const other = await this.stored(path);
          if (other === null) throw error;
          return other;
        },
      );
    } finally {
      await rm(beside, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async stored(path: string): Promise<ChatFileSet | null> {
    try {
      return setOf(JSON.parse(await readFile(join(path, 'set.json'), 'utf8')));
    } catch {
      return null;
    }
  }

  private async fill(folder: string, refs: readonly ChatFileRef[], loader: ChatFileLoader, load: Load): Promise<ChatFileSet> {
    const until = this.deps.now() + LOAD_PATIENCE_MS;
    const kept: KeptChatFile[] = [];
    const left: LeftChatFile[] = [];
    let total = 0;
    for (const [index, ref] of refs.entries()) {
      if (load.cancelled) break;
      const n = index + 1;
      const file = n > CHAT_FILE_LIMITS.files ? { why: 'too_many' as const, name: undefined } : await this.one(ref, total, loader, until);
      if ('why' in file) {
        left.push({ name: ref.name ?? file.name ?? UNNAMED_FILE, why: file.why });
        continue;
      }
      await writeFile(join(folder, String(n)), file.bytes, { mode: 0o600 });
      total += file.bytes.length;
      kept.push({ n, name: file.name, type: file.type, size: file.bytes.length, ...(file.link === undefined ? {} : { link: file.link }), ...(file.source === undefined ? {} : { source: file.source }) });
    }
    return { kept, left };
  }

  /** One checked file. `total` is what the message has brought before it. */
  private async one(
    ref: ChatFileRef,
    total: number,
    loader: ChatFileLoader,
    until: number,
  ): Promise<{ readonly bytes: Buffer; readonly name: string; readonly type: string; readonly link?: KeptChatFile['link']; readonly source?: ChatFileSource } | { readonly why: ChatFileWhy; readonly name?: string }> {
    const refusedFor = (size: number): ChatFileWhy | null =>
      size > CHAT_FILE_LIMITS.fileBytes ? 'too_big' : total + size > CHAT_FILE_LIMITS.messageBytes ? 'too_many' : null;
    if (ref.why !== undefined) return { why: ref.why };
    if (ref.ref === null) return { why: 'not_loaded' };
    const announced = refusedFor(ref.size ?? 0);
    if (announced !== null) return { why: announced };
    const loaded = await this.patiently(() => loader(ref), until);
    if ('why' in loaded) return loaded;
    const { bytes, link, source } = loaded;
    if (bytes.length === 0) return { why: 'not_loaded' };
    const refused = refusedFor(bytes.length);
    if (refused !== null) return { why: refused };
    const { name, type } = described(ref.name ?? loaded.name ?? null, ref.type ?? loaded.type ?? null);
    if ((await this.deps.check(name, type, bytes)) === null) return { bytes, name, type, link, source };
    return link === undefined ? { why: 'kind', name } : { bytes, name, type: UNKNOWN_TYPE, link, source };
  }

  private async patiently(call: () => ReturnType<ChatFileLoader>, until: number): ReturnType<ChatFileLoader> {
    for (let tries = 1; ; tries += 1) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof ChatFileTryLater) || tries >= LOAD_MAX_TRIES) return { why: 'not_loaded' };
        const wait = Math.max(1, error.retryAfterSeconds ?? 1) * 1_000;
        if (this.deps.now() + wait > until) return { why: 'not_loaded' };
        await this.deps.sleep(wait);
      }
    }
  }
}

/** The file sets of this process. The approval gate, the ties and the threads share them. */
export const chatFiles = new ChatFiles();
