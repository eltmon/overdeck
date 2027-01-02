/**
 * The machine's posts in Google Chat (PAN-7718 WI-3). Google's app token never leaves the connect
 * Worker, so a post is an `integration-chat` frame to the overdeck.ai directory, which makes the call
 * (PAN-7717).
 *
 * - The `postId` is derived from the record's key and from what the post is (D-8). The Worker and
 *   Google drop a second post with the same id, so a caller may send one again after a restart.
 * - An answer goes out in parts (D-9), one after the other and 1.1 seconds apart, because Google takes
 *   one write per second and space. The first part that fails ends the post. A retry sends every part
 *   again, and the ones that arrived do not appear twice.
 * - `keepLineBreaks` marks the single line breaks of an answer before it is cut, because the added spaces
 *   count in a part's bytes. A card needs none: the Worker writes `<br>` there.
 * - `patienceMs` is how long a post may wait in all when Google or the Worker asks for time
 *   (`try_later`). Without it the post fails at once, and the caller's next pass tries again (D-13).
 * - `updateCard` replaces a card by the same key and `what` that `postCard` had, so nobody has to keep
 *   Google's name of the message (PAN-7719). `updateText` does the same for a text, with its first part only (PAN-8249).
 * - `file` loads one file of a message piece by piece (PAN-7891): the directory's socket takes no large frames.
 *
 * - `react` puts 👀 or 👍 on a message of a person (PAN-8485). It makes one try.
 * - `postFile` brings one file in pieces and then posts the link to it as a message of its own (PAN-8250, PAN-8329). It waits when it is
 *   told to, until its `signal` stops it. A second try uploads the file again and posts it with the same id.
 *
 * Every failure is a `GoogleChatPostError` with a fixed reason, never with text of the message.
 */
import { createHash } from 'node:crypto';

import { CHAT_FILE_LIMITS, INTEGRATION_CHAT_LIMITS, type IntegrationChatAnswer, type IntegrationChatCall, type IntegrationChatCard, type IntegrationChatError, type IntegrationChatFile, type IntegrationChatMessage } from '@overdeck/contracts';

import { unlessAborted } from '../../../lib/time-limit.js';
import { keepLineBreaks } from './answer-line-breaks.js';
import { ChatFileTryLater, type ChatFileLoader } from './chat-files.js';
import { googleChatFileText } from './google-chat-file-text.js';
import { splitMessage } from './google-chat-text.js';
import { IntegrationRequestError, requestIntegration, type IntegrationDirectoryPort, type IntegrationRequestErrorCode } from './integration-requests.js';

/** The pause between two parts of one answer. */
export const PART_PAUSE_MS = 1_100;
/** D-13: how long one post may wait in all when it is told to try later and nobody repeats it. */
export const POST_PATIENCE_MS = 30_000;

/** How long one piece of a file may take. The Worker itself gives Google 20 seconds. */
export const FILE_PIECE_TIMEOUT_MS = 30_000;

/** `upload_unanswered`: nobody answered the first piece of a file. A Worker from before PAN-8250 does that. */
export type GoogleChatPostReason = IntegrationChatError | IntegrationRequestErrorCode | 'upload_unanswered' | 'unknown';

export class GoogleChatPostError extends Error {
  constructor(
    readonly reason: GoogleChatPostReason,
    /** How long to wait before the next try; null when nobody said. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`The Google Chat post failed: ${reason}`);
    this.name = 'GoogleChatPostError';
  }
}

const TRANSIENT: readonly GoogleChatPostReason[] = ['try_later', 'timeout', 'upstream_unavailable'];

/** A failure that a later try may not meet. */
export function isGoogleChatTransient(error: unknown): boolean {
  return error instanceof GoogleChatPostError && TRANSIENT.includes(error.reason);
}

/** This machine has no connection to overdeck.ai: nothing was sent, so it counts as no failure. */
export function isGoogleChatOffline(error: unknown): boolean {
  return error instanceof GoogleChatPostError && error.reason === 'offline';
}

export interface GoogleChatTarget {
  /** Bare ids, as in `GoogleChatInbound`. */
  readonly space: string;
  readonly thread: string | null;
  /** The one person who sees the post; null for everybody. */
  readonly viewer: string | null;
}

/** `key` is the record's key and `what` names the post within the record. */
export type GoogleChatPost = { readonly key: string; readonly what: string } & ({ readonly markdown: string } | { readonly card: IntegrationChatCard });

export type GoogleChatCardPost = { readonly key: string; readonly what: string; readonly card: IntegrationChatCard };

/** A file of an answer. `what` must differ for another name and for other bytes. */
export interface GoogleChatFilePost {
  readonly key: string;
  readonly what: string;
  readonly name: string;
  readonly bytes: Buffer;
}

export type GoogleChatTextPost = { readonly key: string; readonly what: string; readonly markdown: string };

export interface GoogleChatCallOptions {
  readonly patienceMs?: number;
}

export interface GoogleChatApi {
  /** The overdeck.ai directory is connected. */
  isOnline(): boolean;
  /** Resolves when every part is posted. */
  post(installationId: string, to: GoogleChatTarget, post: GoogleChatPost, options?: GoogleChatCallOptions): Promise<void>;
  /**
   * Resolves when the file stands in the space: a text file as one message with its whole content, any other as a card
   * with a download link (PAN-8329). The Worker keeps an encrypted copy for that link, because Google refuses the
   * attachments of our app (docs/GOOGLE-CHAT-LIVE-CHECK.md).
   */
  postFile(installationId: string, to: GoogleChatTarget, file: GoogleChatFilePost, options: { readonly signal: AbortSignal }): Promise<void>;
  /** Resolves with the thread that the card is in, when Google named one. */
  postCard(installationId: string, to: GoogleChatTarget, post: GoogleChatCardPost, options?: GoogleChatCallOptions): Promise<string | null>;
  /** Replaces the whole card that was posted in `space` with the same `key` and `what`. */
  updateCard(installationId: string, space: string, post: GoogleChatCardPost, options?: GoogleChatCallOptions): Promise<void>;
  /** Replaces the text that was posted in `space` with the same `key` and `what`. One message, so only the first part. */
  updateText(installationId: string, space: string, post: GoogleChatTextPost, options?: GoogleChatCallOptions): Promise<void>;
  /** Puts Overdeck's reaction on a message; `message` is Google's own id of it. */
  react(installationId: string, space: string, message: string, mark: 'seen' | 'started'): Promise<void>;
  /** The space of the person's direct messages with the app; null when they have none. */
  direct(installationId: string, person: string, options?: GoogleChatCallOptions): Promise<string | null>;
  /** The bytes of a file by the ticket that came with its message; null when it is larger than Overdeck passes on. */
  file(installationId: string, space: string, ticket: string): Promise<Buffer | null>;
}

/** At the start of the dashboard the files of waiting messages are loaded before overdeck.ai is connected. */
const OFFLINE_WAIT_SECONDS = 30;

/** One file of a message in `space`, as `ChatFiles` takes it. */
export async function loadGoogleChatFile(api: Pick<GoogleChatApi, 'file'>, installationId: string, space: string, ticket: string | null): ReturnType<ChatFileLoader> {
  if (ticket === null) return { why: 'not_loaded' };
  try {
    const bytes = await api.file(installationId, space, ticket);
    return bytes === null ? { why: 'too_big' } : { bytes };
  } catch (error) {
    if (isGoogleChatOffline(error)) throw new ChatFileTryLater(OFFLINE_WAIT_SECONDS);
    if (error instanceof GoogleChatPostError && error.reason === 'try_later') throw new ChatFileTryLater(error.retryAfterSeconds);
    return { why: 'not_loaded' };
  }
}

export interface GoogleChatApiDeps {
  readonly directory: IntegrationDirectoryPort;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** D-8: the same post always has the same id; the second part of an answer ends in `-2`. */
function postIdOf(key: string, what: string, part: number): string {
  const digest = createHash('sha256').update(`${key}\n${what}`).digest('hex').slice(0, 32);
  return part === 1 ? digest : `${digest}-${part}`;
}

/** The messages that an answer becomes. */
const partsOf = (markdown: string): string[] => splitMessage(keepLineBreaks(markdown));

export function createGoogleChatApi({
  directory,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
}: GoogleChatApiDeps): GoogleChatApi {
  /** One call, whose answer is of its own kind. */
  async function send<O extends IntegrationChatCall['op']>(workspaceId: string, call: Extract<IntegrationChatCall, { op: O }>, timeoutMs?: number): Promise<Extract<IntegrationChatAnswer, { op: O }>> {
    const result = await requestIntegration(directory, { type: 'integration-chat', provider: 'google-chat', workspaceId, call }, timeoutMs).catch((error: unknown) => {
      throw new GoogleChatPostError(error instanceof IntegrationRequestError ? error.code : 'unknown');
    });
    if (!result.ok) throw new GoogleChatPostError(result.error, result.retryAfterSeconds);
    if (result.answer.op !== call.op) throw new GoogleChatPostError('unknown');
    return result.answer as Extract<IntegrationChatAnswer, { op: O }>;
  }

  /** Repeats a call that is told to try later, until the time `until`. */
  async function patiently<T>(until: number, call: () => Promise<T>, pause = sleep): Promise<T> {
    for (;;) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof GoogleChatPostError) || error.reason !== 'try_later') throw error;
        const wait = Math.max(1, error.retryAfterSeconds ?? 1) * 1_000;
        if (now() + wait > until) throw error;
        await pause(wait);
      }
    }
  }

  return {
    isOnline: () => directory.isOnline(),
    async post(installationId, to, post, { patienceMs = 0 } = {}) {
      const until = now() + patienceMs;
      const messages: IntegrationChatMessage[] =
        'card' in post ? [{ kind: 'card', card: post.card }] : partsOf(post.markdown).map((text) => ({ kind: 'text', text }));
      for (const [index, message] of messages.entries()) {
        if (index > 0) await sleep(PART_PAUSE_MS);
        await patiently(until, () => send<'post'>(installationId, { op: 'post', postId: postIdOf(post.key, post.what, index + 1), ...to, message }));
      }
    },
    async postFile(installationId, to, { key, what, name, bytes }, { signal }) {
      const { uploadPieceBytes } = INTEGRATION_CHAT_LIMITS;
      const size = bytes.length;
      // Only the signal ends the waiting.
      const call = <T>(run: () => Promise<T>): Promise<T> => patiently(Infinity, () => unlessAborted(run(), signal), (ms) => unlessAborted(sleep(ms), signal));
      const post = (message: IntegrationChatMessage | IntegrationChatFile, timeoutMs?: number) =>
        call(() => send<'post'>(installationId, { op: 'post', postId: postIdOf(key, what, 1), ...to, message }, timeoutMs));
      const asText = googleChatFileText(name, bytes);
      if ('text' in asText) {
        await post({ kind: 'text', text: asText.text });
        return;
      }
      let ticket: string | null = null;
      for (let offset = 0; offset < size; offset += uploadPieceBytes) {
        const piece = { op: 'upload', space: to.space, name, size, offset, ticket, data: bytes.subarray(offset, offset + uploadPieceBytes).toString('base64') } as const;
        const answer: Extract<IntegrationChatAnswer, { op: 'upload' }> = await call(() => send<'upload'>(installationId, piece, FILE_PIECE_TIMEOUT_MS)).catch((error: unknown) => {
          throw offset === 0 && error instanceof GoogleChatPostError && error.reason === 'timeout' ? new GoogleChatPostError('upload_unanswered') : error;
        });
        if (answer.done !== offset + uploadPieceBytes >= size) throw new GoogleChatPostError('unknown');
        ticket = answer.ticket;
      }
      if (ticket === null) throw new GoogleChatPostError('unknown');
      await post({ kind: 'file', ticket }, FILE_PIECE_TIMEOUT_MS);
    },
    async postCard(installationId, to, { key, what, card }, { patienceMs = 0 } = {}) {
      const message = { kind: 'card', card } as const;
      return (await patiently(now() + patienceMs, () => send<'post'>(installationId, { op: 'post', postId: postIdOf(key, what, 1), ...to, message }))).thread;
    },
    async updateCard(installationId, space, { key, what, card }, { patienceMs = 0 } = {}) {
      const message = { kind: 'card', card } as const;
      await patiently(now() + patienceMs, () => send<'update'>(installationId, { op: 'update', postId: postIdOf(key, what, 1), space, message }));
    },
    async updateText(installationId, space, { key, what, markdown }, { patienceMs = 0 } = {}) {
      const message = { kind: 'text', text: partsOf(markdown)[0]! } as const;
      await patiently(now() + patienceMs, () => send<'update'>(installationId, { op: 'update', postId: postIdOf(key, what, 1), space, message }));
    },
    async react(installationId, space, message, mark) {
      await send<'react'>(installationId, { op: 'react', space, message, mark });
    },
    async direct(installationId, person, { patienceMs = 0 } = {}) {
      return (await patiently(now() + patienceMs, () => send<'direct'>(installationId, { op: 'direct', person }))).space;
    },
    async file(installationId, space, ticket) {
      const { fileBytes, pieceBytes } = CHAT_FILE_LIMITS;
      const pieces: Buffer[] = [];
      let size: number | null = null;
      for (let offset = 0; size === null || offset < size; offset += pieceBytes) {
        const piece = await send<'file'>(installationId, { op: 'file', space, ticket, offset }, FILE_PIECE_TIMEOUT_MS);
        if (piece.size > fileBytes) return null;
        const bytes = Buffer.from(piece.data, 'base64');
        // Another size, or a piece of another length, is not the file that was asked for.
        if ((size !== null && piece.size !== size) || bytes.length !== Math.min(pieceBytes, piece.size - offset)) throw new GoogleChatPostError('unknown');
        size = piece.size;
        pieces.push(bytes);
      }
      return Buffer.concat(pieces);
    },
  };
}
