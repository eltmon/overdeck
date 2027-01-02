/**
 * The messages that a conversation prepares for its connected place by itself (PAN-8348), for example to bring a file
 * that it promised in an answer. The tool `prepare_chat_message` calls `prepare`.
 *
 * - Nothing here posts. The message goes to the approval gate, which sends it at once (`sendPrepared`, PAN-8465), and
 *   the conversation reads in the result whether it went. When the owner wants to see messages first, it waits for their
 *   Send instead (`keepPrepared`), and the place hears nothing before that.
 * - Its place is one that is tied to the calling conversation: the one of the earlier message in `replyTo`, else the one
 *   that `place` names, else the only one.
 * - The files go through the checks of an answer (`AnswerFiles.copy`) into a set of their own, and the text through the
 *   one that every answer passes (`safeAnswer`).
 * - Calls of one conversation run one after the other, so one message waits at the end.
 *
 * Nothing here logs. A path or a name appears only in the answer to the conversation.
 */
import { randomUUID } from 'node:crypto';

import { chatFileWhyText } from '@overdeck/contracts';

import type { TiedConversation } from '../../../lib/overdeck/conversation-successor.js';
import type { ApprovalGate } from './approval-gate.js';
import type { PreparedMessage } from './approval-kept-answers.js';
import { type AnswerFiles, hidesSecret, keptFiles } from './chat-answer-files.js';
import { ONLY_FILES, withNotAttached } from './chat-file-lines.js';
import { chatFileKey, type ChatFiles, type LeftChatFile } from './chat-files.js';
import type { ChatName } from './chat-request.js';
import { preparedCommand } from './chat-tie-look.js';
import type { ChatTie, ChatTies, EarlierMessage } from './chat-ties.js';
import { memberText } from './linear-agent-api.js';

export interface PreparedMessagesDeps {
  readonly ties: Pick<ChatTies, 'all' | 'earlier' | 'owner' | 'hinted' | 'answeredByHand'>;
  /** What the conversation of a tie means now. */
  resolve(name: string): TiedConversation;
  readonly answerFiles: Pick<AnswerFiles, 'copy'>;
  readonly files: Pick<ChatFiles, 'forget'>;
  /** The provider of a tie; null while it is not there. */
  port(tie: ChatTie): { readonly name: ChatName; safeAnswer(text: string): string; enabled(): Promise<boolean> } | null;
  /** What ends a post so that people know how to answer; empty when no such line is needed. */
  hintFor(tie: ChatTie): Promise<string>;
  readonly keepPrepared: ApprovalGate['keepPrepared'];
  readonly sendPrepared: ApprovalGate['sendPrepared'];
  readonly showFirst: ApprovalGate['showFirst'];
  now(): number;
}

/** What the conversation asks for. */
export interface MessageToPrepare {
  readonly text: string | null;
  readonly files: readonly string[];
  /** The id of an earlier chat message, whose thread gets this one. */
  readonly replyTo: string | null;
  /** The name or the id of a connected place. */
  readonly place: string | null;
}

export type PrepareResult =
  | {
      readonly ok: true;
      readonly place: string;
      /** `Slack` */
      readonly service: string;
      readonly thread: 'new' | 'reply';
      /** It took the place of one that waited. */
      readonly replaced: boolean;
      /** It is in the place already. Absent: it waits for the owner. */
      readonly sent?: true;
      readonly kept: readonly { readonly name: string; readonly size: number }[];
      readonly left: readonly LeftChatFile[];
      /** Where files may lie; null when none were named. */
      readonly folders: readonly string[] | null;
    }
  | { readonly ok: false; readonly status: 404 | 409; readonly code: string; readonly error: string };

type Refusal = Extract<PrepareResult, { ok: false }>;
type Target = { readonly tie: ChatTie; readonly earlier: EarlierMessage | null };

const refuse = (code: string, error: string, status: 404 | 409 = 409): Refusal => ({ ok: false, status, code, error });
const NO_PLACE = refuse(
  'no-connected-place',
  'This conversation is not connected to a Slack channel or a Google Chat space, so it cannot prepare a message for one. Your operator can connect it.',
);
const UNKNOWN = refuse('unknown-message', 'No earlier chat message with this id is known. Leave reply_to out to start a new message.', 404);
const OFF = refuse('chat-off', 'The chat service of this place is not connected to Overdeck now, so nothing was prepared. Tell your operator.');
const BEING_SENT = refuse('being-sent', 'Your operator sends the message that you prepared before right now, so this one was not kept. Try again in a few minutes.');
const NOTHING = refuse('nothing-to-send', 'There is neither a text nor a file to send.');

/** Whom a reply is certainly for (PAN-8410): nobody for a new message, for one that answers the owner, and when no id was kept. */
function personOf(earlier: EarlierMessage | null): PreparedMessage['person'] {
  if (earlier?.writerId === undefined) return null;
  const { writerId: id, writer } = earlier;
  return { id, name: writer === id ? null : writer };
}

/** A name as people type it: with or without the `#` of a channel, in any case. */
const plainName = (name: string): string => name.trim().replace(/^#/, '').toLowerCase();

function placeNamed(ties: readonly ChatTie[], named: string | null): ChatTie | Refusal {
  const [only, ...others] = ties;
  if (named === null && others.length === 0) return only!;
  if (named !== null) {
    const byId = ties.filter(({ place }) => place === named);
    const found = byId.length > 0 ? byId : ties.filter(({ placeLabel }) => plainName(placeLabel) === plainName(named));
    if (found.length === 1) return found[0]!;
  }
  const list = ties.map(({ placeLabel, place }) => `"${memberText(placeLabel)}" (${place})`).join(', ');
  return refuse('choose-place', `${named === null ? 'This conversation is connected to several places.' : 'This is not the name or the id of one connected place.'} Name one of these in place: ${list}.`);
}

const isRefusal = (value: ChatTie | Target | Refusal): value is Refusal => 'ok' in value;

export class PreparedMessages {
  /** The last call of each conversation that is on its way. */
  private readonly calls = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: PreparedMessagesDeps) {}

  /** Keeps a message for the owner of the place. It takes the place of the one that waits there. */
  prepare(conversation: string, message: MessageToPrepare): Promise<PrepareResult> {
    const call = (this.calls.get(conversation) ?? Promise.resolve()).then(() => this.keep(conversation, message));
    const settled = call.catch(() => undefined).then(() => {
      if (this.calls.get(conversation) === settled) this.calls.delete(conversation);
    });
    this.calls.set(conversation, settled);
    return call;
  }

  private async keep(conversation: string, message: MessageToPrepare): Promise<PrepareResult> {
    const { deps } = this;
    const target = await this.targetOf(conversation, message);
    if (isRefusal(target)) return target;
    const { tie, earlier } = target;
    const port = deps.port(tie);
    if (port === null || !(await port.enabled().catch(() => false))) return OFF;
    const owner = await deps.ties.owner(tie);
    if (owner === null) return OFF;

    const id = randomUUID();
    const key = chatFileKey(tie.provider, tie.installationId, `prepared:${id}`);
    const said = message.text?.trim() ? message.text : null;
    let isKept = false;
    try {
      const copied = message.files.length === 0 ? null : await deps.answerFiles.copy(key, tie, conversation, message.files);
      if (copied !== null && !copied.ok) return refuse('no-files-here', copied.error);
      const { kept, left } = copied?.set ?? { kept: [], left: [] };
      if (said === null && kept.length === 0) {
        return left.length === 0 ? NOTHING : refuse('nothing-to-send', `There is no text, and none of the files can be sent: ${left.map(({ name, why }) => `${name} (${chatFileWhyText(why)})`).join(', ')}.`);
      }
      const hint = await deps.hintFor(tie);
      const at = deps.now();
      const thread = earlier?.thread ?? null;
      const raw = withNotAttached(said ?? ONLY_FILES, left);
      const prepared: PreparedMessage = {
        id,
        tieId: tie.id,
        door: tie.provider,
        payload: preparedCommand(tie, { id, thread, ownerId: owner.id, at }),
        owner,
        place: { key: tie.place, label: tie.placeLabel },
        threadKey: `${tie.installationId}|${tie.place}|${thread ?? ''}`,
        conversation,
        text: port.safeAnswer(raw) + hint,
        to: earlier === null ? null : { writer: earlier.writer, at: new Date(earlier.at).toISOString() },
        person: personOf(earlier),
        ...(hidesSecret(raw, left) ? { secret: true } : {}),
        ...(copied === null ? {} : { files: keptFiles(key, copied.set) }),
      };
      const waits = deps.showFirst();
      const outcome = waits ? deps.keepPrepared(prepared) : await deps.sendPrepared(prepared);
      if (outcome === 'being-sent') return BEING_SENT;
      if (outcome === 'off') return OFF;
      if (outcome === 'empty') return NOTHING;
      // The gate has the files now, and ends them.
      isKept = true;
      if (outcome !== null && typeof outcome === 'object') return refuse('not-sent', outcome.why);
      // One that takes the place of another had its line counted already.
      if (outcome !== 'replaced' && hint !== '') await deps.ties.hinted(tie.id).catch(() => undefined);
      // Whoever it answers needs no reminder, and no line that no answer came (PAN-8503).
      await deps.ties.answeredByHand(tie.id, thread).catch(() => undefined);
      return {
        ok: true, place: memberText(tie.placeLabel), service: port.name.label, thread: earlier === null ? 'new' : 'reply', replaced: outcome === 'replaced',
        ...(waits ? {} : { sent: true as const }),
        kept: kept.map(({ name, size }) => ({ name, size })), left, folders: copied?.folders ?? null,
      };
    } finally {
      // The gate has the files of a message that it keeps.
      if (!isKept && message.files.length > 0) await deps.files.forget(key).catch(() => undefined);
    }
  }

  private async targetOf(conversation: string, { replyTo, place }: MessageToPrepare): Promise<Target | Refusal> {
    const { ties, resolve } = this.deps;
    const mine = (await ties.all()).filter((tie) => {
      const resolved = resolve(tie.conversation);
      return resolved.kind === 'ok' && resolved.conversation.name === conversation;
    });
    if (mine.length === 0) return NO_PLACE;
    if (replyTo !== null) {
      const earlier = await ties.earlier(replyTo);
      return earlier !== null && mine.some(({ id }) => id === earlier.tie.id) ? { tie: earlier.tie, earlier: earlier.message } : UNKNOWN;
    }
    const tie = placeNamed(mine, place);
    return isRefusal(tie) ? tie : { tie, earlier: null };
  }
}
