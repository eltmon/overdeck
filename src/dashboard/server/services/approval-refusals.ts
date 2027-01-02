/**
 * What the approval gate answers when it does not do what was asked. Every text is for the owner.
 */
import { AUTOMATIC_SECONDS, type MessageService, type ToApproveFeed } from '@overdeck/contracts';

import type { ForeignMessageRecord } from '../../../lib/overdeck/foreign-message-records.js';

export const SERVICE_NAMES: Record<MessageService, string> = {
  slack: 'Slack', 'google-chat': 'Google Chat', linear: 'Linear', github: 'GitHub', jira: 'Jira', rally: 'Rally',
  telegram: 'Telegram', discord: 'Discord', feishu: 'Feishu', lark: 'Lark', imessage: 'Messages',
  'shared-session': 'Shared session', team: 'Team', machine: 'Linked machine', app: 'Connected app',
};

export interface GateResult {
  readonly status: number;
  readonly body: Record<string, unknown> | ToApproveFeed;
}

export const refuse = (status: number, code: string, error: string): GateResult => ({ status, body: { error, code } });
export const NOT_OWNER = refuse(403, 'owner-only', 'Only the owner can read or decide messages in To approve, from their own sign-in.');
export const UNKNOWN = refuse(404, 'unknown-message', 'There is no such message. It may have been deleted 30 days after it ended.');
export const DECIDED = refuse(409, 'already-decided', 'This message was already decided. Nothing was sent.');
export const OLD_REVISION = refuse(409, 'changed', 'The message changed after you read it. Read it again, then decide.');

export const FILES_LOADING = refuse(409, 'files-loading', 'Overdeck still loads the files of this message. Try again in a moment.');
export const GOES_ON_ALREADY = refuse(409, 'already-decided', 'This message was decided, or goes on already. It cannot be stopped any more.');
export const BAD_SECONDS = refuse(400, 'bad-seconds', `seconds must be a whole number from ${AUTOMATIC_SECONDS.min} to ${AUTOMATIC_SECONDS.max}`);
export const BAD_PEOPLE = refuse(400, 'bad-people', 'Send { id, seconds }, { id, remove: true }, { paused }, { showFirst } or { asker, mayStartWork }.');
export const NO_ASKER = refuse(404, 'unknown-asker', 'This person did not write in a connected place, or the place is not connected any more. Reload the page.');
export const NO_PERSON = refuse(404, 'unknown-person', 'Automatic approval is not switched on for this person any more.');
export const NO_CERTAIN_PERSON = refuse(400, 'no-person', 'Nobody can be sure whom this message is for, so it cannot go out by itself.');
export const PEOPLE_NOT_READ = refuse(409, 'people-not-read', 'Overdeck could not check who can read this place now, so it was not switched on. Try again later.');
export const GOES_OUT_AT_ONCE = refuse(409, 'goes-out-at-once', 'Messages of Overdeck go out at once now, so there is nothing to count down. Send this one yourself.');
export const NO_ANSWER_TO_HOLD = refuse(400, 'no-answer-first', 'No answer to this message can be shown to you first.');
export const NOTHING_TO_SEND = refuse(409, 'nothing-to-send', 'The message has no words, and none of its files can be passed on. Add a text, or decline it.');
export const NO_FILE = refuse(404, 'unknown-file', 'There is no such file. The files of a message are deleted when it was decided.');

/** The yes of a page that says of a download link that it goes out as text (PAN-8329). */
export const LINKS_NOT_SHOWN = refuse(409, 'files-not-shown', 'This page is too old to show how a file goes out. Reload the page or update the app, or press Send without the files.');

/** The yes of a page that cannot show the files. `count` is the number that its card names. */
export function filesNotShown(count: number, hasText: boolean): GateResult {
  const [files, them] = count === 1 ? ['1 file', 'it'] : [`${count} files`, 'them'];
  const what = hasText ? files : `${files} and no text`;
  const error = `This message has ${what}, and this page is too old to pass ${them} on. Reload the page or update the app.`;
  return refuse(409, 'files-not-shown', hasText ? `${error} To send only the text, approve again.` : error);
}

export const isSeconds = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= AUTOMATIC_SECONDS.min && value <= AUTOMATIC_SECONDS.max;

export const serviceOff = ({ door }: ForeignMessageRecord): GateResult =>
  refuse(409, 'service-off', `${SERVICE_NAMES[door as MessageService]} is not connected to this Overdeck now, so nothing was sent.`);
