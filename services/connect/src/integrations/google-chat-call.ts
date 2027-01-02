/**
 * Decoding of an `integration-chat` call (PAN-7717 WI-2). Input is untrusted: a call is rebuilt from its
 * known keys only, and anything malformed or over its limit is null, which fails the whole frame.
 *
 * Text a person reads is cleaned instead of refused, so that an answer with a terminal colour code is
 * not lost. Ids, cursors and button values are never changed: they must arrive exactly as sent.
 */
import { CHAT_FILE_LIMITS } from '../../../../packages/contracts/src/chat-files.ts';
import type { IntegrationChatCall, IntegrationChatCard, IntegrationChatFile, IntegrationChatMessage } from '../../../../packages/contracts/src/connect.ts';
import { INTEGRATION_CHAT_LIMITS as LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { googleChatThreadKey } from '../../../../packages/contracts/src/google-chat.ts';
import { isObject } from './install-base.ts';

const POST_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const PERSON_RE = /^\d{1,64}$/;
/** Google's name of a message, such as `x.y`; only dots would be another address. */
const MESSAGE_RE = /^(?!\.+$)[0-9A-Za-z_.-]{1,128}$/;
const PAGE_RE = /^[\x21-\x7e]{1,2048}$/;
/** What `encryptToken` writes: a key id and two base64 texts, joined by dots. */
const TICKET_RE = /^[0-9A-Za-z+/=.]+$/;
const BASE64_RE = /^[0-9A-Za-z+/]+={0,2}$/;
/** Every control character but the tab and the line feed. */
// eslint-disable-next-line no-control-regex -- text must not carry control characters
const TEXT_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex -- a title and a label are one line
const LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]+/g;
/** `readGoogleChatEvent` drops a click whose value has a line break, U+2028 and U+2029 included. */
// eslint-disable-next-line no-control-regex -- a value must not carry control characters
const VALUE_RE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/;

/** The call in a frame's `call`, or null when it is not one of the nine calls. */
export function chatCallOf(value: unknown): IntegrationChatCall | null {
  if (!isObject(value)) return null;
  switch (value['op']) {
    case 'post': {
      const target = messageTarget(value, fileOf(value['message']) ?? messageOf(value['message']));
      const { thread, viewer } = value;
      if (target === null || (viewer !== null && !matches(PERSON_RE, viewer))) return null;
      if (thread !== null && (typeof thread !== 'string' || googleChatThreadKey(target.space, thread) === null)) return null;
      return { op: 'post', ...target, thread, viewer };
    }
    case 'update': {
      const target = messageTarget(value, messageOf(value['message']));
      return target === null ? null : { op: 'update', ...target };
    }
    case 'delete': {
      const { postId, space } = value;
      return matches(POST_ID_RE, postId) && isSpace(space) ? { op: 'delete', postId, space } : null;
    }
    case 'people': {
      const { space, page } = value;
      if (!isSpace(space) || (page !== null && !matches(PAGE_RE, page))) return null;
      return { op: 'people', space, page };
    }
    case 'react': {
      const { space, message, mark } = value;
      if (!isSpace(space) || !matches(MESSAGE_RE, message) || (mark !== 'seen' && mark !== 'started')) return null;
      return { op: 'react', space, message, mark };
    }
    case 'spaces':
      return { op: 'spaces' };
    case 'direct':
      return matches(PERSON_RE, value['person']) ? { op: 'direct', person: value['person'] } : null;
    case 'file': {
      const { space, ticket, offset } = value;
      if (!isSpace(space) || !isTicket(ticket) || !isPieceOffset(offset)) return null;
      return { op: 'file', space, ticket, offset };
    }
    case 'upload': {
      const { space, size, offset, ticket, data } = value;
      const name = lineOf(value['name'], CHAT_FILE_LIMITS.nameChars);
      if (!isSpace(space) || name === null || !isWhole(size) || size < 1 || size > CHAT_FILE_LIMITS.fileBytes) return null;
      if (!isWhole(offset) || offset >= size || offset % LIMITS.uploadPieceBytes !== 0) return null;
      if (offset === 0 ? ticket !== null : !isTicket(ticket)) return null;
      if (typeof data !== 'string' || base64Bytes(data) !== Math.min(LIMITS.uploadPieceBytes, size - offset)) return null;
      return { op: 'upload', space, name, size, offset, ticket: ticket as string | null, data };
    }
    default:
      return null;
  }
}

/** What a post and an update share. */
function messageTarget<M>(call: Record<string, unknown>, message: M | null): { postId: string; space: string; message: M } | null {
  const { postId, space } = call;
  return matches(POST_ID_RE, postId) && isSpace(space) && message !== null ? { postId, space, message } : null;
}

/** An uploaded file; only a post can carry one. */
function fileOf(value: unknown): IntegrationChatFile | null {
  return isObject(value) && value['kind'] === 'file' && isTicket(value['ticket']) ? { kind: 'file', ticket: value['ticket'] } : null;
}

function messageOf(value: unknown): IntegrationChatMessage | null {
  if (!isObject(value)) return null;
  if (value['kind'] === 'text') {
    const text = textOf(value['text']);
    return text === null ? null : { kind: 'text', text };
  }
  if (value['kind'] !== 'card') return null;
  const card = cardOf(value['card']);
  return card === null ? null : { kind: 'card', card };
}

function cardOf(value: unknown): IntegrationChatCard | null {
  if (!isObject(value) || !Array.isArray(value['buttons']) || value['buttons'].length > LIMITS.buttons) return null;
  const title = lineOf(value['title'], LIMITS.titleChars);
  const text = textOf(value['text']);
  if (title === null || text === null) return null;
  const buttons: Array<IntegrationChatCard['buttons'][number]> = [];
  for (const entry of value['buttons'] as unknown[]) {
    const label = isObject(entry) ? lineOf(entry['label'], LIMITS.labelChars) : null;
    const buttonValue = isObject(entry) ? entry['value'] : null;
    if (label === null || !matches(VALUE_RE, buttonValue) || buttonValue.length > LIMITS.valueChars) return null;
    buttons.push({ label, value: buttonValue });
  }
  if (value['input'] === null) return { title, text, buttons, input: null };
  // What a person types travels with a click, so an input without a button could never be sent.
  const label = isObject(value['input']) ? lineOf(value['input']['label'], LIMITS.labelChars) : null;
  return label === null || buttons.length === 0 ? null : { title, text, buttons, input: { label } };
}

function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n/g, '\n').replace(TEXT_CONTROL_RE, '');
  return text.trim() === '' || text.length > LIMITS.textChars ? null : text;
}

function lineOf(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const line = value.replace(LINE_CONTROL_RE, ' ').trim();
  return line === '' || line.length > max ? null : line;
}

function isSpace(value: unknown): value is string {
  return typeof value === 'string' && googleChatThreadKey(value, null) !== null;
}

function isTicket(value: unknown): value is string {
  return matches(TICKET_RE, value) && value.length <= CHAT_FILE_LIMITS.refChars;
}

function isWhole(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** How many bytes a base64 text holds; null when it is not one. */
function base64Bytes(data: string): number | null {
  if (data.length % 4 !== 0 || !BASE64_RE.test(data)) return null;
  return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

/** Where a piece of a file that may be passed on can start. */
function isPieceOffset(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value < CHAT_FILE_LIMITS.fileBytes && value % CHAT_FILE_LIMITS.pieceBytes === 0;
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === 'string' && pattern.test(value);
}
