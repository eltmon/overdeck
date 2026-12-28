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
 * - `patienceMs` is how long a post may wait in all when Google or the Worker asks for time
 *   (`try_later`). Without it the post fails at once, and the caller's next pass tries again (D-13).
 *
 * Every failure is a `GoogleChatPostError` with a fixed reason, never with text of the message.
 */
import { createHash } from 'node:crypto';

import type { IntegrationChatCard, IntegrationChatError, IntegrationChatMessage } from '@overdeck/contracts';

import { splitMessage } from './google-chat-text.js';
import { IntegrationRequestError, requestIntegration, type IntegrationDirectoryPort, type IntegrationRequestErrorCode } from './integration-requests.js';

/** The pause between two parts of one answer. */
export const PART_PAUSE_MS = 1_100;

export type GoogleChatPostReason = IntegrationChatError | IntegrationRequestErrorCode | 'unknown';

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

export interface GoogleChatApi {
  /** The overdeck.ai directory is connected. */
  isOnline(): boolean;
  /** Resolves when every part is posted. */
  post(installationId: string, to: GoogleChatTarget, post: GoogleChatPost, options?: { readonly patienceMs?: number }): Promise<void>;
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

export function createGoogleChatApi({
  directory,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
}: GoogleChatApiDeps): GoogleChatApi {
  async function send(workspaceId: string, to: GoogleChatTarget, postId: string, message: IntegrationChatMessage): Promise<void> {
    const { space, thread, viewer } = to;
    const result = await requestIntegration(directory, {
      type: 'integration-chat',
      provider: 'google-chat',
      workspaceId,
      call: { op: 'post', postId, space, thread, viewer, message },
    }).catch((error: unknown) => {
      throw new GoogleChatPostError(error instanceof IntegrationRequestError ? error.code : 'unknown');
    });
    if (!result.ok) throw new GoogleChatPostError(result.error, result.retryAfterSeconds);
  }

  return {
    isOnline: () => directory.isOnline(),
    async post(installationId, to, post, { patienceMs = 0 } = {}) {
      const until = now() + patienceMs;
      const messages: IntegrationChatMessage[] =
        'card' in post ? [{ kind: 'card', card: post.card }] : splitMessage(post.markdown).map((text) => ({ kind: 'text', text }));
      for (const [index, message] of messages.entries()) {
        if (index > 0) await sleep(PART_PAUSE_MS);
        for (;;) {
          try {
            await send(installationId, to, postIdOf(post.key, post.what, index + 1), message);
            break;
          } catch (error) {
            if (!(error instanceof GoogleChatPostError) || error.reason !== 'try_later') throw error;
            const wait = Math.max(1, error.retryAfterSeconds ?? 1) * 1_000;
            if (now() + wait > until) throw error;
            await sleep(wait);
          }
        }
      }
    },
  };
}
