/**
 * The files that a conversation sends with its answer to a chat message (PAN-8250 WI-2). The tool
 * `attach_chat_files` names them while the turn runs, and their bytes are copied then, so a later change on
 * disk changes nothing.
 *
 * - The set is an ordinary one of `ChatFiles` under a key of its own (`answerFileKey`), so the limits, the
 *   kinds, the storage and the sweep are the existing ones. Each call replaces the whole set.
 * - A file must lie in the conversation's folder, its project or its scratch folder, and may not hold a key, a
 *   password or a sign-in. One that is refused stands in the set with its reason.
 * - For Google Chat a text file that one message can bring unchanged goes out as text (`google-chat-file-text.ts`), and
 *   any other file as a download link (`link`, PAN-8329). Slack takes the composer's kinds.
 * - Calls for one message run one after the other. `take` ends them: the runner asks for the set when it has
 *   the answer, and a call after that gets 409.
 * - `copy` loads the files of a message that a conversation prepares by itself too (`chat-prepared-messages.ts`,
 *   PAN-8348), so there is one check of what may go out.
 * - Each kept file remembers where it was and the checksum of its bytes, so that a message that goes out by itself can
 *   find out whether the file changed (PAN-8410).
 *
 * Nothing here logs. A path or a name appears only in the answer to the conversation.
 */
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

import { CHAT_FILE_LIMITS, chatFileRef, type ChatFileRef, UNNAMED_FILE } from '@overdeck/contracts';

import { isAccessFile } from '../../../lib/access-files.js';
import { getAgentTmpDir, shortScratchName } from '../../../lib/agent-tmpdir.js';
import { getConversationByName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { answerWithFilesKey, getForeignMessageByEvent } from '../../../lib/overdeck/foreign-message-records.js';
import { listProjectsAsync, resolveProjectKeyForCwdAsync } from '../../../lib/projects.js';
import { readFileInside } from '../../../lib/read-inside.js';
import { encodeClaudeProjectDir } from '../../../lib/runtimes/storage/claude-code.js';
import { findSecretMatches, redactSensitiveText } from '../../../lib/secret-redaction.js';
import type { KeptAnswer } from './approval-answer-files.js';
import { NO_CHAT_FILES, type ChatFileLoader, type ChatFiles, type ChatFileSet, type LeftChatFile } from './chat-files.js';
import { lookCommand } from './chat-tie-look.js';
import { answerFileKey, type ChatTie, type ChatTieProvider, type ChatTies, type TiedMessage } from './chat-ties.js';
import { isInsidePath } from './file-roots.js';
import { googleChatFileText, isTextName } from './google-chat-file-text.js';
import { overdeckHomes } from './outside-files.js';

/** Where the files of a conversation may lie. Relative paths start at `cwd`. */
export interface AnswerFolders {
  readonly cwd: string;
  readonly folders: readonly string[];
}

export interface AnswerFilesDeps {
  readonly ties: Pick<ChatTies, 'messages' | 'change'>;
  readonly files: Pick<ChatFiles, 'load' | 'forget'>;
  folders(conversation: string): Promise<AnswerFolders>;
  /** The provider refused files in this place a short time ago (D-6). */
  placeRefuses(door: ChatTieProvider, placeKey: string): boolean;
}

export type AttachResult =
  | { readonly ok: true; readonly set: ChatFileSet; readonly folders: readonly string[] }
  | { readonly ok: false; readonly status: 404 | 409; readonly code: string; readonly error: string };

/** What `copy` kept, or why the place takes no files. */
export type CopyResult = Extract<AttachResult, { ok: true }> | { readonly ok: false; readonly error: string };

const UNKNOWN: AttachResult = { ok: false, status: 404, code: 'unknown-message', error: 'No chat message with this id waits for an answer of this conversation.' };
const ANSWERED: AttachResult = {
  ok: false, status: 409, code: 'answer-made', error: 'The answer to this message was already made. Files can come only with a later answer.',
};

export class AnswerFiles {
  /** The last call of each message that is on its way. */
  private readonly calls = new Map<string, Promise<unknown>>();
  /** The messages whose answer is made. */
  private readonly closed = new Set<string>();

  constructor(private readonly deps: AnswerFilesDeps) {}

  /** Why the answer cannot have files; null when it can. */
  refusal(message: TiedMessage, tie: ChatTie): string | null {
    if (this.deps.placeRefuses(tie.provider, tie.place)) return `${refusedBy(tie)}, so this answer cannot have any.`;
    // No door can answer the owner's message without a thread, so nothing could wait for a yes.
    return message.entryId === undefined && lookCommand(message, tie) === null ? 'This answer cannot have files.' : null;
  }

  /** Keeps these files for the answer, and none that an earlier call named. */
  attach(conversation: string, messageId: string, paths: readonly string[]): Promise<AttachResult> {
    // Asked now: a call that came before `take` still counts, and `take` waits for it.
    const isLate = this.closed.has(messageId);
    const call = (this.calls.get(messageId) ?? Promise.resolve()).then(() => this.replace(conversation, messageId, paths, isLate));
    const settled = call.catch(() => undefined).then(() => {
      if (this.calls.get(messageId) === settled) this.calls.delete(messageId);
    });
    this.calls.set(messageId, settled);
    return call;
  }

  /** The files of an answer that is made; null when the conversation named none. Later calls get 409. */
  async take(tie: ChatTie, { id }: Pick<TiedMessage, 'id'>): Promise<ChatFileSet | null> {
    this.closed.add(id);
    await this.calls.get(id);
    const jobs = await this.deps.ties.messages();
    for (const known of this.closed) if (!jobs.some(({ message }) => message.id === known)) this.closed.delete(known);
    if (jobs.find(({ message }) => message.id === id)?.message.attached !== true) return null;
    // Also after a restart: a set that is stored is not loaded again.
    return this.deps.files.load(answerFileKey(tie, id), [], async () => ({ why: 'not_loaded' }));
  }

  /** The answer goes without files, or nobody gets it. */
  async drop(tie: ChatTie, message: Pick<TiedMessage, 'id'>): Promise<void> {
    if ((await this.take(tie, message)) !== null) await this.deps.files.forget(answerFileKey(tie, message.id));
  }

  /** Loads these files as the set `key`, in the place of what it had. Who asks has to forget the set. */
  async copy(key: string, tie: ChatTie, conversation: string, paths: readonly string[]): Promise<CopyResult> {
    const { files } = this.deps;
    if (this.deps.placeRefuses(tie.provider, tie.place)) return { ok: false, error: `${refusedBy(tie)}, so this message cannot have any.` };
    const { cwd, folders } = await this.deps.folders(conversation);
    await files.forget(key);
    const set = paths.length > 0 ? await files.load(key, refsOf(paths, cwd), loaderFor(tie.provider, folders)) : NO_CHAT_FILES;
    return { ok: true, set, folders };
  }

  private async replace(conversation: string, messageId: string, paths: readonly string[], isLate: boolean): Promise<AttachResult> {
    const { ties, files } = this.deps;
    const job = await this.find(messageId);
    if (job === undefined || job.message.conversation !== conversation) return UNKNOWN;
    const { message, tie } = job;
    // After a restart only the gate still knows that it has the answer.
    if (isLate || !isOpen(message) || getForeignMessageByEvent(answerWithFilesKey(messageId)) !== null) return ANSWERED;
    const refusal = this.refusal(message, tie);
    if (refusal !== null) return { ok: false, status: 409, code: 'no-files-here', error: refusal };

    const key = answerFileKey(tie, messageId);
    const copied = await this.copy(key, tie, conversation, paths);
    if (!copied.ok) return { ok: false, status: 409, code: 'no-files-here', error: copied.error };
    const { set, folders } = copied;
    const attached = paths.length > 0 ? true : undefined;
    // `sending` may have become `sent` meanwhile.
    for (let state = message.state; ; ) {
      if ((await ties.change({ id: messageId, state }, { attached })) !== null) return { ok: true, set, folders };
      const now = (await this.find(messageId))?.message;
      if (now === undefined || now.state === state || !isOpen(now)) break;
      state = now.state;
    }
    await files.forget(key);
    return ANSWERED;
  }

  private async find(messageId: string) {
    return (await this.deps.ties.messages()).find(({ message }) => message.id === messageId);
  }
}

const refusedBy = ({ provider }: ChatTie): string => `${provider === 'slack' ? 'Slack' : 'Google Chat'} refused files in this place`;

/** What the approval gate keeps of a set. */
export function keptFiles(key: string, { kept, left }: ChatFileSet): NonNullable<KeptAnswer['files']> {
  const names = kept.map(({ name }) => name);
  const sources = kept.flatMap(({ name, source }) => (source === undefined ? [] : [{ name, ...source }]));
  return { key, names: [...names, ...left.map(({ name }) => name)], kept: names, sources };
}

/** `text` is the one before its secrets were hidden. A file that was left out because it may hold one counts too. */
export function hidesSecret(text: string, left: readonly LeftChatFile[]): boolean {
  return redactSensitiveText(text) !== text || left.some(({ why }) => why === 'secret');
}

function isOpen({ state }: Pick<TiedMessage, 'state'>): boolean {
  return state === 'sending' || state === 'sent';
}

/** One ref for each path. Every name is there once, because a send counts by name which files arrived. */
function refsOf(paths: readonly string[], cwd: string): readonly ChatFileRef[] {
  const names = new Set<string>();
  return [...new Set(paths.map((path) => resolve(cwd, path)))].map((path) => {
    const ref = chatFileRef({ name: basename(path), type: null, ref: path });
    const name = ref.name ?? UNNAMED_FILE;
    const extension = extname(name);
    const stem = name.slice(0, name.length - extension.length);
    let unique = name;
    for (let n = 2; names.has(unique); n += 1) {
      const end = ` (${n})${extension}`;
      unique = `${stem.slice(0, Math.max(1, CHAT_FILE_LIMITS.nameChars - end.length))}${end}`;
    }
    names.add(unique);
    return { ...ref, name: unique };
  });
}

/** Reads a file that an agent names by its path in `ref`, for a place where others read it. */
export function loaderFor(provider: ChatTieProvider, folders: readonly string[]): ChatFileLoader {
  const homes = overdeckHomes();
  return async ({ name, ref }) => {
    const file = await readFileInside(ref!, folders, CHAT_FILE_LIMITS.fileBytes);
    if (!file.ok) return { why: file.why };
    const { location, bytes } = file;
    const extension = extname(name!).toLowerCase();
    if (isAccessFile(location, { overdeckHomes: await homes })) return { why: 'secret' };
    if (bytes.length === 0) return { why: 'empty' };
    if (isTextName(name!) && holdsSecret(bytes.toString('utf8'), extension, await homes)) return { why: 'secret' };
    const asText = provider === 'google-chat' ? googleChatFileText(name!, bytes) : null;
    const source = { path: location, sha256: createHash('sha256').update(bytes).digest('hex') };
    if (asText === null || 'text' in asText) return { bytes, source };
    return { bytes, source, link: asText.why === 'service_kind' ? 'binary' : 'text' };
  };
}

function holdsSecret(text: string, extension: string, homes: readonly string[]): boolean {
  try {
    if (findSecretMatches(text).length > 0) return true;
  } catch {
    return true;
  }
  return (extension === '.patch' || extension === '.diff') && patchedPaths(text).some((path) => isAccessFile(path, { overdeckHomes: homes }));
}

/** The files that a patch changes. A relative one gets a folder, so that `dev/x` is not taken for a device. */
function patchedPaths(text: string): readonly string[] {
  return [...text.matchAll(/^(?:---|\+\+\+) ([^\t\r\n]+)/gm)].flatMap(([, named]) => {
    const path = named!.trim().replace(/^"(.*)"$/, '$1');
    return path === '/dev/null' ? [] : [isAbsolute(path) ? path : join('/patch', path)];
  });
}

type FolderFacts = Pick<LegacyConversation, 'cwd' | 'projectKey' | 'harness' | 'claudeSessionId'>;

/**
 * D-4: the folder of the conversation, the one of its registered project, and the scratch folder of this session,
 * which only Claude Code has. A folder that is the home folder or holds it would open everything, so it does not count.
 */
export async function answerFolders({ cwd, projectKey, harness, claudeSessionId }: FolderFacts, home = homedir()): Promise<AnswerFolders> {
  const key = projectKey ?? (await resolveProjectKeyForCwdAsync(cwd).catch(() => null));
  const project = key === null ? undefined : (await listProjectsAsync().catch(() => [])).find((candidate) => candidate.key === key)?.config.path;
  const realHome = await realpath(home).catch(() => home);
  const own = await Promise.all([cwd, ...(project === undefined ? [] : [project])].map(real));
  const uid = process.getuid?.();
  const scratch: readonly (string | null)[] =
    (harness ?? 'claude-code') !== 'claude-code' || claudeSessionId === null || uid === undefined
      ? []
      : await Promise.all([join('s', shortScratchName(claudeSessionId)), join(encodeClaudeProjectDir(cwd), claudeSessionId)].map((name) => real(join(getAgentTmpDir(), `claude-${uid}`, name))));
  const folders = [...own.filter((folder) => folder !== null && dirname(folder) !== folder && !isInsidePath(folder, realHome)), ...scratch.filter((folder) => folder !== null)];
  return { cwd, folders: [...new Set(folders as string[])] };
}

const real = (path: string): Promise<string | null> => realpath(path).catch(() => null);

/** `folders` of the live deps. */
export async function foldersOfConversation(name: string): Promise<AnswerFolders> {
  const conversation = getConversationByName(name);
  return conversation === null ? { cwd: '/', folders: [] } : answerFolders(conversation);
}
