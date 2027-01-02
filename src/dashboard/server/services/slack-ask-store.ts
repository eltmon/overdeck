/**
 * The Slack ask records (PAN-6602 WI-3, D-7, NFR-1): `chat-ask-store.ts` with Slack's channel and thread
 * time. The file is `${OVERDECK_HOME}/integrations/slack-asks.json`.
 */
import { join } from 'node:path';

import { getOverdeckHome } from '../../../lib/paths.js';
import { CHAT_ASKS_MAX, CHAT_ASKS_RETAIN_MS, ChatAskStore, type ChatAskRecord } from './chat-ask-store.js';

export type { ChatAskOutcome as SlackAskOutcome, ChatAskState as SlackAskState, ChatAskSubject as SlackAskSubject } from './chat-ask-store.js';

export const SLACK_ASKS_FILENAME = 'integrations/slack-asks.json';
export const SLACK_ASKS_MAX = CHAT_ASKS_MAX;
export const SLACK_ASKS_RETAIN_MS = CHAT_ASKS_RETAIN_MS;
/** Opens the log lines of the asks. */
export const SLACK_ASK_LOG_TAG = 'slack-ask';

/** `installationId` is the Slack workspace (team id), and `person` a Slack user id. */
export interface SlackAskRecord extends ChatAskRecord {
  /** `threadTs` is null for a question of a connected conversation that works on no message (PAN-8481). */
  readonly thread: { readonly key: string; readonly channel: string; readonly threadTs: string | null };
  /** The direct message of the ask. */
  readonly dm: { readonly channel: string; readonly ts: string } | null;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** Undefined when the value has the wrong shape. Built anew, so no unknown field is kept. */
function dmOf(value: unknown): SlackAskRecord['dm'] | undefined {
  if (value === null) return null;
  const { channel, ts } = fieldsOf(value);
  return isText(channel) && isText(ts) ? { channel, ts } : undefined;
}

export class SlackAskStore extends ChatAskStore<SlackAskRecord> {
  constructor(path: () => string = () => join(getOverdeckHome(), SLACK_ASKS_FILENAME)) {
    super({
      path,
      logTag: SLACK_ASK_LOG_TAG,
      read(shared, raw) {
        const { key, channel, threadTs } = fieldsOf(raw.thread);
        const dm = dmOf(raw.dm);
        if (!isText(key) || !isText(channel) || !(threadTs === null || isText(threadTs)) || dm === undefined) return null;
        return { ...shared, thread: { key, channel, threadTs }, dm };
      },
    });
  }
}
