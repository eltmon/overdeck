/**
 * PAN-8197: Gmail for a managed bot. Reading and writing are two sign-ins.
 *
 * - `mail.read` reaches only mail that has one of the chosen labels now, whatever a search says.
 * - `mail.draft` writes drafts, and sends only a draft that the bot wrote itself. The operator reads the whole mail as Google has it, and
 *   exactly these bytes are sent: when the draft is another one by then, also by one letter, the step ends.
 */
import { MANAGED_BOT_APP_LIMIT_MAX } from '@overdeck/contracts';

import { isManagedBotAppDraft, keepManagedBotAppDraft } from '../../../../lib/overdeck/managed-bot-app-records.js';
import { GoogleError } from './apps-google-client.js';
import { ADDRESS, type Args, asText, cut, type GoogleAt, type GoogleWork, hashOf, linksOfHtml, maybeText, ONE_LINE, only, textOf, textsOf, wordsOfHtml } from './apps-google-parts.js';
import { AppRefusal } from './apps-refusals.js';
import { ownOffer } from './apps-source.js';
import { objectWith } from './authority-admission.js';
import { chatAnswer as answer } from './chats-binding.js';

const MAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const ID = /^[\w-]{6,200}$/;
const FOUND_MAX = 20;
/** One search runs for each label. */
const LABELS_MAX = Math.min(10, MANAGED_BOT_APP_LIMIT_MAX);
const TEXT_MAX = 30_000;
const SHOWN_MAX = 12_000;
const PEOPLE_MAX = 50;
const FILES_MAX = 5;
const FILES_BYTES = 3 * 1024 * 1024;
const RAW_BYTES = 16 * 1024 * 1024;
/** So much of a page is read. What a bot or a person gets of it is far shorter. */
const HTML_MAX = 1_000_000;
/** Never in an answer and never the start of a rule, whatever else they have. */
const UNSENT = ['DRAFT', 'SPAM', 'TRASH'];

interface Part {
  readonly mimeType?: string;
  readonly filename?: string;
  readonly headers?: ReadonlyArray<{ readonly name?: string; readonly value?: string }>;
  readonly body?: { readonly data?: string; readonly size?: number; readonly attachmentId?: string };
  readonly parts?: readonly Part[];
}
export interface GmailMessage {
  readonly id: string;
  readonly threadId?: string;
  readonly labelIds?: readonly string[];
  readonly snippet?: string;
  readonly payload?: Part;
  readonly raw?: string;
}

const header = (message: GmailMessage, name: string): string =>
  (message.payload?.headers ?? []).filter((entry) => entry.name?.toLowerCase() === name).map(({ value }) => value ?? '').join(', ');
const partsOf = (part: Part | undefined): Part[] => (part === undefined ? [] : [part, ...(part.parts ?? []).flatMap(partsOf)]);

/** `html`: the words of the page, when they are others than those of the plain text. `isWhole`: each part is in one of the fields. */
function bodyOf(message: GmailMessage): { readonly text: string; readonly html: string | null; readonly page: string; readonly isWhole: boolean; readonly files: ReadonlyArray<{ readonly name: string; readonly type: string; readonly bytes: number }> } {
  const parts = partsOf(message.payload);
  const read = (type: string): string[] => parts.filter((part) => part.mimeType === type && !part.filename && part.body?.data !== undefined).map((part) => Buffer.from(part.body!.data!, 'base64url').toString('utf8'));
  const page = read('text/html').join('\n');
  const [plain, html] = [read('text/plain').join('\n').trim(), wordsOfHtml(page.slice(0, HTML_MAX))];
  const words = (text: string): string => text.replace(/\s+/g, ' ').trim();
  return {
    text: plain || html, html: plain !== '' && html !== '' && words(plain) !== words(html) ? html : null, page,
    isWhole: parts.every(({ mimeType = '', filename, body, parts: inner = [] }) => {
      const isText = mimeType === 'text/plain' || mimeType === 'text/html';
      return inner.length > 0 || Boolean(filename) || (isText ? body?.data !== undefined : body?.attachmentId !== undefined) || (!body?.size && !body?.data && !body?.attachmentId);
    }),
    files: parts.filter((part) => part.filename || part.body?.attachmentId).map((part) => ({ name: part.filename || '(no name)', type: part.mimeType ?? '', bytes: part.body?.size ?? 0 })),
  };
}

/** The labels of the account, by their names. */
async function labelIds({ app, google }: GoogleAt): Promise<Map<string, string>> {
  const { labels = [] } = await google.json<{ labels?: Array<{ id?: string; name?: string }> }>(app, `${MAIL}/labels`);
  return new Map(labels.flatMap(({ id, name }) => (id && name ? [[name, id] as const] : [])));
}

async function chosenIds(at: GoogleAt): Promise<Map<string, string>> {
  const all = await labelIds(at);
  return new Map((at.app.limits.labels ?? []).flatMap((name) => (all.has(name) ? [[name, all.get(name)!] as const] : [])));
}

const isReachable = (message: GmailMessage, chosen: ReadonlyMap<string, string>): boolean => {
  const has = message.labelIds ?? [];
  return !UNSENT.some((label) => has.includes(label)) && [...chosen.values()].some((id) => has.includes(id));
};

const getMessage = ({ app, google }: GoogleAt, id: string, query = 'format=full'): Promise<GmailMessage> => google.json<GmailMessage>(app, `${MAIL}/messages/${encodeURIComponent(id)}?${query}`, { maxBytes: RAW_BYTES });

const facts = (message: GmailMessage) => ({ message: message.id, from: header(message, 'from'), to: header(message, 'to'), subject: header(message, 'subject'), date: header(message, 'date') });

// ---- what starts a rule ----

/**
 * Whether Gmail's finding says that DMARC passed for this domain. A sender chooses parts of that text, such as the envelope address and the
 * name of a signature, so only the one entry of DMARC counts. What could be read in two ways proves nothing.
 */
function provesDomain(results: string, domain: string): boolean {
  const quoted = results.match(/"[^"]*"/g) ?? [];
  if (results.includes('\\') || results.replace(/"[^"]*"/g, '').includes('"') || quoted.some((text) => /[;()\s]/.test(text))) return false;
  // Remarks go first. One of them can hold what a forwarder says about DMARC.
  const plain = results.replace(/\([^()]*\)/g, ' ');
  if (/[()]/.test(plain) || plain.match(/dmarc/gi)?.length !== 1) return false;
  const [by, ...findings] = plain.split(';').map((entry) => entry.trim().toLowerCase().split(/\s+/));
  const [result, ...about] = findings.find(([first]) => first?.startsWith('dmarc=')) ?? [];
  return by?.join(' ') === 'mx.google.com' && result === 'dmarc=pass' && about.includes(`header.from=${domain.toLowerCase()}`);
}

/** The address in `From`, when Gmail found that its domain stands behind it. Anybody can write any name there. */
function provenSender(message: GmailMessage): string | null {
  const from = header(message, 'from');
  const address = (/<([^<>]+)>\s*$/.exec(from)?.[1] ?? from).trim();
  // Gmail puts its own finding first, above what a sender wrote into the mail.
  const first = (message.payload?.headers ?? []).find(({ name }) => name?.toLowerCase() === 'authentication-results')?.value ?? '';
  return ADDRESS.test(address) && provesDomain(first, address.slice(address.lastIndexOf('@') + 1)) ? address : null;
}

export interface ArrivedMail {
  readonly id: string;
  readonly sender: string | null;
  readonly text: string;
}
export interface MailNews {
  /** From here on the next time. */
  readonly historyId: string;
  readonly mails: readonly ArrivedMail[];
  /** Google no longer knew what came since the last time. */
  readonly hasGap: boolean;
}

const HISTORY_PAGES = 10;

/** What came in since `since`; null for the first time, which only says from where. */
export async function mailSince(at: GoogleAt, since: string | null): Promise<MailNews> {
  const { app, google } = at;
  const fromNow = async (hasGap: boolean): Promise<MailNews> => ({ historyId: String((await google.json<{ historyId?: unknown }>(app, `${MAIL}/profile`)).historyId ?? ''), mails: [], hasGap });
  if (since === null) return fromNow(false);
  const chosen = await chosenIds(at);
  const ids = [...chosen.values()];
  const found = new Set<string>();
  let [historyId, pageToken] = [since, ''];
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    let answer: { historyId?: unknown; nextPageToken?: string; history?: Array<{ id?: unknown; messagesAdded?: Array<{ message?: GmailMessage }>; labelsAdded?: Array<{ message?: GmailMessage; labelIds?: string[] }> }> };
    try {
      answer = await google.json(app, `${MAIL}/history?${new URLSearchParams([['startHistoryId', since], ['historyTypes', 'messageAdded'], ['historyTypes', 'labelAdded'], ['maxResults', '100'], ...(pageToken ? [['pageToken', pageToken]] : [])])}`);
    } catch (error) {
      if (error instanceof GoogleError && error.code === 'missing') return fromNow(true);
      throw error;
    }
    for (const entry of answer.history ?? []) {
      for (const { message } of entry.messagesAdded ?? []) if (message && ids.some((id) => message.labelIds?.includes(id))) found.add(message.id);
      for (const { message, labelIds: added } of entry.labelsAdded ?? []) if (message && ids.some((id) => added?.includes(id))) found.add(message.id);
      if (entry.id !== undefined) historyId = String(entry.id);
    }
    pageToken = answer.nextPageToken ?? '';
    // After the last page the answer itself says how far it goes. Before it, the next look goes on at the last entry.
    if (pageToken === '') {
      historyId = String(answer.historyId ?? historyId);
      break;
    }
  }
  const mails: ArrivedMail[] = [];
  for (const id of found) {
    try {
      const message = await getMessage(at, id);
      if (!isReachable(message, chosen)) continue;
      const { text, files } = bodyOf(message);
      const names = files.map(({ name }) => name).join(', ');
      mails.push({ id, sender: provenSender(message), text: [`Mail: ${id}`, `From: ${header(message, 'from')}`, `To: ${header(message, 'to')}`, `Date: ${header(message, 'date')}`, `Subject: ${header(message, 'subject')}`, ...(names ? [`Files: ${names}`] : []), '', text].join('\n') });
    } catch (error) {
      // Deleted since.
      if (!(error instanceof GoogleError && error.code === 'missing')) throw error;
    }
  }
  return { historyId, mails, hasGap: false };
}

// ---- read ----

const SEARCH = ownOffer({
  name: 'gmail_search', readOnly: true, description: 'Searches the mail that has one of the labels the operator chose, newest first, and answers up to 20 with their ids.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'As in the search field of Gmail, such as from:ada@example.com newer_than:7d.' }, label: { type: 'string', description: 'One of the chosen labels. Without it, all of them.' } } },
});
const READ = ownOffer({
  name: 'gmail_read', readOnly: true, description: 'Reads one mail that has one of the chosen labels: who wrote it, its text, and the names of its files. `reply` is what gmail_draft needs for an answer.',
  inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'The id from gmail_search or from the rule.' } }, required: ['message'] },
});

export const googleMailRead: GoogleWork = {
  offers: [SEARCH, READ],
  prepare: async () => null,
  revision: async () => null,
  async call(at, operation, args) {
    const chosen = await chosenIds(at);
    if (operation === READ.name) {
      const message = await getMessage(at, textOf(only(args, ['message']), 'message', 200, ID));
      if (!isReachable(message, chosen)) throw new AppRefusal('outside-limits');
      const { text, files } = bodyOf(message);
      const reply = { thread: message.threadId, message: header(message, 'message-id'), references: header(message, 'references') };
      return asText({ ...facts(message), cc: header(message, 'cc'), labels: [...chosen].filter(([, id]) => message.labelIds?.includes(id)).map(([name]) => name), files, reply, text: cut(text, TEXT_MAX) });
    }
    only(args, ['query', 'label']);
    const [query, label] = [maybeText(args, 'query', 500), maybeText(args, 'label', 225)];
    if (label !== null && !chosen.has(label)) throw new AppRefusal('outside-limits');
    const found = new Set<string>();
    for (const id of label === null ? chosen.values() : [chosen.get(label)!]) {
      const { messages = [] } = await at.google.json<{ messages?: GmailMessage[] }>(at.app, `${MAIL}/messages?${new URLSearchParams({ labelIds: id, maxResults: String(FOUND_MAX), ...(query === null ? {} : { q: query }) })}`);
      for (const message of messages) found.add(message.id);
    }
    const messages = await Promise.all([...found].map((id) => getMessage(at, id, 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date')));
    const at20 = messages.filter((message) => isReachable(message, chosen)).sort((a, b) => Date.parse(header(b, 'date')) - Date.parse(header(a, 'date'))).slice(0, FOUND_MAX);
    return asText({ labels: [...chosen.keys()], mails: at20.map((message) => ({ ...facts(message), begins: wordsOfHtml(message.snippet ?? '') })) });
  },
  async limits(at, value) {
    const labels = objectWith(value, ['labels'])?.['labels'];
    if (!Array.isArray(labels) || labels.length > LABELS_MAX || !labels.every((name): name is string => typeof name === 'string' && name.length <= 225)) return { refused: answer(400, 'invalid-request', `labels must be at most ${LABELS_MAX} names`) };
    const all = await labelIds(at);
    const wanted = [...new Set(labels.map((name) => name.trim()).filter(Boolean))];
    const unknown = wanted.filter((name) => !all.has(name) || UNSENT.includes(all.get(name)!));
    if (unknown.length > 0) return { refused: answer(409, 'unknown-label', `This mailbox has no label ${unknown.join(', ')} that a bot can use. Write each name as Gmail shows it; the inbox is INBOX.`) };
    return { patch: { limits: { labels: wanted }, widened: wanted.some((name) => !(at.app.limits.labels ?? []).includes(name)) } };
  },
  async test(at) {
    const count = (await chosenIds(at)).size;
    return `The sign-in works. ${count === 0 ? 'No label is chosen, so the bot can read nothing yet.' : `The bot can read mail with ${count} ${count === 1 ? 'label' : 'labels'}.`}`;
  },
};

// ---- write ----

const DRAFT = ownOffer({
  name: 'gmail_draft', readOnly: false, staysPrivate: true, description: 'Writes a draft into the mailbox. Nobody gets it. To send it, ask with gmail_send_draft.',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'array', items: { type: 'string' }, description: 'Plain addresses, without names.' }, cc: { type: 'array', items: { type: 'string' } }, bcc: { type: 'array', items: { type: 'string' } },
      subject: { type: 'string' }, text: { type: 'string', description: 'Plain text.' },
      files: { type: 'array', items: { type: 'string' }, description: `Paths of at most ${FILES_MAX} files in your folders.` },
      reply: { type: 'object', description: '`reply` from gmail_read, for an answer to that mail. The subject has to be the same.' },
    },
    required: ['to', 'subject', 'text'],
  },
});
const SEND = ownOffer({
  name: 'gmail_send_draft', readOnly: false, description: 'Asks to send a draft that gmail_draft made. The person reads the whole mail first. After a change of the draft it has to be asked again.',
  inputSchema: { type: 'object', properties: { draft: { type: 'string', description: 'The id from gmail_draft.' } }, required: ['draft'] },
});

const mimeWord = (text: string): string => {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  // An encoded word has at most 75 characters, and holds whole letters.
  const words: string[] = [];
  let word = '';
  for (const letter of text) {
    if (Buffer.byteLength(word + letter) > 45) { words.push(word); word = ''; }
    word += letter;
  }
  return [...words, word].map((part) => `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`).join('\r\n ');
};
const lines76 = (bytes: Buffer): string => bytes.toString('base64').replace(/.{76}/g, '$&\r\n');
const fileNameParameter = (name: string): string => (/^[\w .()+-]+$/.test(name) ? `filename="${name}"` : `filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`)}`);

interface Mail {
  readonly to: readonly string[]; readonly cc: readonly string[]; readonly bcc: readonly string[]; readonly subject: string; readonly text: string;
  readonly reply: { readonly thread: string; readonly message: string; readonly references: string } | null;
}

function mailOf(args: Args): Mail {
  const people = (name: string): readonly string[] => textsOf(args, name, PEOPLE_MAX, ADDRESS);
  const [to, cc, bcc] = [people('to'), people('cc'), people('bcc')];
  if (to.length === 0) throw new AppRefusal('invalid-arguments');
  let reply: Mail['reply'] = null;
  if (args['reply'] !== undefined && args['reply'] !== null) {
    const given = objectWith(args['reply'], ['thread', 'message', 'references']);
    if (!given) throw new AppRefusal('invalid-arguments');
    reply = { thread: textOf(given, 'thread', 200, ID), message: textOf(given, 'message', 998, /^<[^<>\s]+>$/), references: maybeText(given, 'references', 8_000, /^(?:<[^<>\s]+>[\s,]*)+$/) ?? '' };
  }
  return { to, cc, bcc, subject: textOf(args, 'subject', 900, ONE_LINE), text: textOf(args, 'text', SHOWN_MAX), reply };
}

function rawMail({ to, cc, bcc, subject, text, reply }: Mail, files: ReadonlyArray<{ readonly name: string; readonly bytes: Buffer }>): string {
  const list = (name: string, people: readonly string[]): string[] => (people.length === 0 ? [] : [`${name}: ${people.join(',\r\n ')}`]);
  const references = reply === null ? [] : [...new Set([...reply.references.match(/<[^<>\s]+>/g) ?? [], reply.message])];
  const head = [
    ...list('To', to), ...list('Cc', cc), ...list('Bcc', bcc), `Subject: ${mimeWord(subject)}`,
    ...(reply === null ? [] : [`In-Reply-To: ${reply.message}`, `References: ${references.join('\r\n ')}`]), 'MIME-Version: 1.0',
  ];
  const body = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', lines76(Buffer.from(text.replace(/\r\n?|\n/g, '\r\n')))];
  if (files.length === 0) return [...head, ...body].join('\r\n');
  const edge = `overdeck-${hashOf([text, files.map(({ name }) => name)]).slice(0, 40)}`;
  const parts = files.map(({ name, bytes }) => ['Content-Type: application/octet-stream', `Content-Disposition: attachment; ${fileNameParameter(name)}`, 'Content-Transfer-Encoding: base64', '', lines76(bytes)]);
  return [...head, `Content-Type: multipart/mixed; boundary="${edge}"`, '', ...[body, ...parts].flatMap((part) => [`--${edge}`, ...part]), `--${edge}--`, ''].join('\r\n');
}

/** The files of a draft with their hashes, so that the one that goes out is the one that was named. */
async function filesOf(at: GoogleAt, jobId: string, paths: readonly string[]): Promise<Array<{ readonly name: string; readonly path: string; readonly bytes: Buffer; readonly sha256: string }>> {
  const files = [];
  for (const path of paths) {
    const { name, bytes } = await at.file(jobId, path);
    files.push({ name, path, bytes, sha256: hashOf(bytes.toString('base64')) });
  }
  if (files.reduce((sum, { bytes }) => sum + bytes.length, 0) > FILES_BYTES) throw new AppRefusal('too-large');
  return files;
}

interface DraftNow { readonly raw: string; readonly thread: string | null; readonly message: GmailMessage }

/** The draft as Google has it now, its bytes and its parts from the same moment. */
async function draftNow({ app, google }: GoogleAt, draft: string): Promise<DraftNow> {
  const get = async (format: string): Promise<GmailMessage> => (await google.json<{ message: GmailMessage }>(app, `${MAIL}/drafts/${encodeURIComponent(draft)}?format=${format}`, { maxBytes: RAW_BYTES })).message;
  const [raw, full] = [await get('raw'), await get('full')];
  // Gmail gives a draft a new message with each change.
  if (raw.id !== full.id || !raw.raw) throw new GoogleError('changed');
  return { raw: raw.raw, thread: raw.threadId ?? null, message: full };
}

function ownDraft({ app }: GoogleAt, args: Args): string {
  const draft = textOf(args, 'draft', 200, ID);
  if (!isManagedBotAppDraft(app.id, draft)) throw new AppRefusal('not-own-draft');
  return draft;
}

export const googleMailDraft: GoogleWork = {
  offers: [DRAFT, SEND],
  async prepare(at, operation, args, jobId) {
    if (operation === DRAFT.name) {
      only(args, ['to', 'cc', 'bcc', 'subject', 'text', 'files', 'reply']);
      const mail = mailOf(args);
      const files = await filesOf(at, jobId, textsOf(args, 'files', FILES_MAX, /^.{1,4000}$/));
      return { revision: null, args: { from: at.app.account, ...mail, files: files.map(({ name, path, bytes, sha256 }) => ({ name, path, bytes: bytes.length, sha256 })) } };
    }
    const draft = ownDraft(at, only(args, ['draft']));
    const { raw, message } = await draftNow(at, draft);
    const { text, html, page, isWhole, files } = bodyOf(message);
    if (!isWhole) throw new AppRefusal('part-not-shown');
    if (page.length > HTML_MAX) throw new AppRefusal('too-large');
    const links = linksOfHtml(page);
    if (text.length + (html?.length ?? 0) + links.join('\n').length > SHOWN_MAX) throw new AppRefusal('too-large');
    const replyTo = header(message, 'reply-to');
    return {
      revision: hashOf(raw),
      args: {
        draft, from: header(message, 'from') || at.app.account, to: header(message, 'to'), cc: header(message, 'cc'), bcc: header(message, 'bcc'), ...(replyTo ? { replyTo } : {}),
        subject: header(message, 'subject'), text, ...(html === null ? {} : { textWithFormat: html }), ...(links.length === 0 ? {} : { links }), files, isReply: header(message, 'in-reply-to') !== '',
      },
    };
  },
  async revision(at, operation, args) {
    if (operation !== SEND.name) return null;
    return hashOf((await draftNow(at, ownDraft(at, args))).raw);
  },
  async call(at, operation, args, effect) {
    const { app, google } = at;
    if (operation === DRAFT.name) {
      const named = args['files'] as ReadonlyArray<{ path: string; sha256: string }>;
      const files = await filesOf(at, effect.jobId, named.map(({ path }) => path));
      if (files.some(({ sha256 }, index) => sha256 !== named[index]!.sha256)) throw new GoogleError('changed');
      const mail = mailOf(args);
      const { id } = await google.json<{ id?: unknown }>(app, `${MAIL}/drafts`, { method: 'POST', body: { message: { raw: Buffer.from(rawMail(mail, files)).toString('base64url'), ...(mail.reply === null ? {} : { threadId: mail.reply.thread }) } } });
      if (typeof id !== 'string') throw new GoogleError('unsure');
      keepManagedBotAppDraft(app.id, id, at.nowMs);
      return asText({ draft: id, sent: false });
    }
    const draft = ownDraft(at, args);
    const { raw, thread } = await draftNow(at, draft);
    if (hashOf(raw) !== effect.revision) throw new GoogleError('changed');
    // The bytes that were read, and not the draft as it may be by now.
    await google.json(app, `${MAIL}/drafts/send`, { method: 'POST', body: { id: draft, message: { raw, ...(thread === null ? {} : { threadId: thread }) } } });
    return asText({ sent: true });
  },
  limits: async () => ({ refused: answer(400, 'no-limits', 'A connection for drafts has no limits to choose. Each mail is sent only after your approval.') }),
  async test({ app, google }) {
    await google.json(app, `${MAIL}/profile`);
    return 'The sign-in works. The bot can write drafts once you allow it, and send none without you.';
  },
};
