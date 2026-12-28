/**
 * The Slack thread records (PAN-6601 WI-4, D-1, NFR-3, NFR-4): `chat-threads.ts` with Slack's channel
 * and thread time. The record is keyed by workspace and thread, and kept for 30 days without work,
 * which is as long as the Worker keeps a thread bound.
 *
 * The file is `${OVERDECK_HOME}/integrations/slack-threads.json`.
 */
import { join } from 'node:path';

import { slackThreadKey } from '@overdeck/contracts';

import { getOverdeckHome } from '../../../lib/paths.js';
import { CHAT_POSTED_KEYS_MAX, CHAT_THREADS_MAX, CHAT_THREADS_RETAIN_MS, ChatThreadStore, type ChatThreadRecord } from './chat-threads.js';

export const SLACK_THREADS_FILENAME = 'integrations/slack-threads.json';
export const SLACK_THREADS_MAX = CHAT_THREADS_MAX;
export const SLACK_THREADS_RETAIN_MS = CHAT_THREADS_RETAIN_MS;
export const SLACK_POSTED_KEYS_MAX = CHAT_POSTED_KEYS_MAX;

/** `key` is `slackRecordKey(installationId, channel, threadTs)`, and `installationId` the workspace (team id). */
export interface SlackThreadRecord extends ChatThreadRecord {
  readonly channel: string;
  /** The `ts` of the thread's first message. */
  readonly threadTs: string;
}

/** `<team>|<thread key>`; null for a channel or time that is not Slack's. */
export function slackRecordKey(installationId: string, channel: string, threadTs: string): string | null {
  const thread = slackThreadKey(channel, threadTs);
  return thread === null ? null : `${installationId}|${thread}`;
}

export class SlackThreadStore extends ChatThreadStore<SlackThreadRecord> {
  constructor(path: () => string = () => join(getOverdeckHome(), SLACK_THREADS_FILENAME)) {
    super({
      path,
      logTag: 'slack-agent',
      read(shared, { channel, threadTs }) {
        if (typeof channel !== 'string' || typeof threadTs !== 'string') return null;
        const key = slackRecordKey(shared.installationId, channel, threadTs);
        return key === null ? null : { ...shared, key, channel, threadTs };
      },
    });
  }
}
