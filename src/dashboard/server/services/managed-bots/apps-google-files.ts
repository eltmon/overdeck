/**
 * PAN-8197: the Drive files that the operator chose in the file picker of Google, and no other ones. Google keeps the sign-in to them
 * (`drive.file`), and Overdeck to those of this one connection.
 *
 * A change of a document or a sheet shows the old and the new text, and who can open the file. The step belongs to that state of the file
 * and to these readers: with another one it ends. For a document Google checks the revision again when it writes. For a sheet
 * it cannot, so Overdeck reads the cells once more right before the write, and a change in that moment would be written over.
 */
import { MANAGED_BOT_APP_LIMIT_MAX, type ManagedBotAppFile } from '@overdeck/contracts';

import { GoogleError } from './apps-google-client.js';
import { type Args, asText, cut, type GoogleAt, type GoogleWork, hashOf, only, textOf } from './apps-google-parts.js';
import { AppRefusal } from './apps-refusals.js';
import { ownOffer, type PreparedToolCall } from './apps-source.js';
import { objectWith } from './authority-admission.js';
import { chatAnswer as answer } from './chats-binding.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const DOCS = 'https://docs.googleapis.com/v1/documents';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const FILE_ID = /^[\w-]{10,200}$/;
const SHEET = 'application/vnd.google-apps.spreadsheet';
const TEXT_MAX = 35_000;
const READ_BYTES = 10 * 1024 * 1024;
const CHANGE_MAX = 6_000;
const CELLS_MAX = 500;
const CELL_MAX = 2_000;
const AROUND = 120;

const FILE_FIELD = { type: 'string', description: 'The id from drive_files.' };
const LIST = ownOffer({ name: 'drive_files', readOnly: true, description: 'Lists the files the operator chose for you, with their ids and kinds.', inputSchema: { type: 'object', properties: {} } });
const READ = ownOffer({ name: 'drive_read', readOnly: true, description: 'Reads the text of a chosen file: a document, a presentation, the first sheet of a spreadsheet as CSV, or a text file.', inputSchema: { type: 'object', properties: { file: FILE_FIELD }, required: ['file'] } });
const READ_DOC = ownOffer({ name: 'docs_read', readOnly: true, description: 'Reads the text of a chosen Google document as docs_edit needs it.', inputSchema: { type: 'object', properties: { file: FILE_FIELD }, required: ['file'] } });
const EDIT_DOC = ownOffer({
  name: 'docs_edit', readOnly: false, description: 'Asks to replace one piece of text in a chosen Google document. The person sees the old and the new text and who can open the document.',
  inputSchema: { type: 'object', properties: { file: FILE_FIELD, find: { type: 'string', description: 'The text as docs_read shows it. It has to be there exactly once, within one paragraph.' }, replace: { type: 'string', description: 'The new text. Empty to delete.' } }, required: ['file', 'find', 'replace'] },
});
const APPEND_DOC = ownOffer({ name: 'docs_append', readOnly: false, description: 'Asks to add text at the end of a chosen Google document. It goes right behind the last letter, so begin it with a line break for a new paragraph.', inputSchema: { type: 'object', properties: { file: FILE_FIELD, text: { type: 'string' } }, required: ['file', 'text'] } });
const RANGE_FIELD = { type: 'string', description: "Such as Sheet1!A1:C10, or 'My sheet'!A1:C10." };
const READ_SHEET = ownOffer({ name: 'sheets_read', readOnly: true, description: 'Reads the cells of a range of a chosen Google sheet, with their formulas.', inputSchema: { type: 'object', properties: { file: FILE_FIELD, range: RANGE_FIELD }, required: ['file', 'range'] } });
const WRITE_SHEET = ownOffer({
  name: 'sheets_write', readOnly: false, description: `Asks to write values into a range of a chosen Google sheet, at most ${CELLS_MAX} cells. They are written as they are, never as formulas. The person sees the old and the new cells.`,
  inputSchema: { type: 'object', properties: { file: FILE_FIELD, range: RANGE_FIELD, values: { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'boolean'] } }, description: 'Rows of cells, as many as the range has.' } }, required: ['file', 'range', 'values'] },
});

function fileOf({ app }: GoogleAt, args: Args): ManagedBotAppFile {
  const id = textOf(args, 'file', 200, FILE_ID);
  const file = app.limits.files?.find((known) => known.id === id);
  if (!file) throw new AppRefusal('outside-limits');
  return file;
}

interface FileNow { readonly id: string; readonly name?: string; readonly mimeType?: string; readonly modifiedTime?: string; readonly trashed?: boolean }
const getFile = ({ app, google }: Pick<GoogleAt, 'app' | 'google'>, id: string): Promise<FileNow> => google.json<FileNow>(app, `${DRIVE}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,modifiedTime,trashed&supportsAllDrives=true`);

/** The file as the connection keeps it, or null when this sign-in cannot open it. */
export async function pickedFile(at: Pick<GoogleAt, 'app' | 'google'>, id: string): Promise<ManagedBotAppFile | null> {
  try {
    const { name = '' } = await getFile(at, id);
    return { id, name: name.slice(0, 200) };
  } catch (error) {
    if (error instanceof GoogleError && (error.code === 'missing' || error.code === 'refused')) return null;
    throw error;
  }
}

const READER_PAGES = 10;

/** Who can open the file, in words: everybody, or the step is refused. A yes counts for the readers that were shown. */
async function audienceOf({ app, google }: GoogleAt, id: string): Promise<readonly string[]> {
  const who: string[] = [];
  let pageToken = '';
  for (let page = 0; page < READER_PAGES; page += 1) {
    const answer = await google.json<{ permissions?: Array<{ id?: string; type?: string; role?: string; emailAddress?: string; domain?: string }>; nextPageToken?: string }>(
      app, `${DRIVE}/files/${encodeURIComponent(id)}/permissions?${new URLSearchParams({ fields: 'permissions(id,type,role,emailAddress,domain),nextPageToken', pageSize: '100', supportsAllDrives: 'true', ...(pageToken ? { pageToken } : {}) })}`,
    ).catch((error: unknown) => {
      if (error instanceof GoogleError && error.code === 'refused') throw new AppRefusal('readers-unknown');
      throw error;
    });
    for (const { id: reader = 'unknown', type, role, emailAddress, domain } of answer.permissions ?? []) {
      who.push(`${type === 'anyone' ? 'Anybody with the link' : type === 'domain' ? `Everybody at ${domain ?? 'the organization'}` : emailAddress ?? `Somebody whose address Google does not say, ${reader}`} (${role ?? 'unknown'})`);
    }
    pageToken = answer.nextPageToken ?? '';
    if (pageToken === '') return who.sort();
  }
  throw new AppRefusal('readers-unknown');
}

// ---- documents ----

interface DocumentBody { readonly content?: ReadonlyArray<{ readonly endIndex?: number; readonly paragraph?: { readonly elements?: ReadonlyArray<{ readonly startIndex?: number; readonly textRun?: { readonly content?: string } }> }; readonly table?: { readonly tableRows?: ReadonlyArray<{ readonly tableCells?: ReadonlyArray<{ readonly content?: DocumentBody['content'] }> }> } }> }
interface DocumentNow { readonly title?: string; readonly revisionId?: string; readonly body?: DocumentBody }
/** A paragraph, with the place of each of its letters in the document. Google counts as JavaScript does. */
interface Paragraph { readonly text: string; readonly places: readonly number[] }

function paragraphsOf(content: DocumentBody['content']): Paragraph[] {
  return (content ?? []).flatMap(({ paragraph, table }): Paragraph[] => {
    if (table) return (table.tableRows ?? []).flatMap(({ tableCells }) => (tableCells ?? []).flatMap((cell) => paragraphsOf(cell.content)));
    if (!paragraph) return [];
    const [text, places] = [[] as string[], [] as number[]];
    for (const { startIndex = 0, textRun } of paragraph.elements ?? []) {
      const run = textRun?.content ?? '';
      text.push(run);
      for (let at = 0; at < run.length; at += 1) places.push(startIndex + at);
    }
    return [{ text: text.join(''), places }];
  });
}

/** The one place of this text. Null when there is none or more than one, or when a picture or a chip is in it. */
function placeOf(paragraphs: readonly Paragraph[], find: string): { readonly from: number; readonly to: number; readonly before: string; readonly after: string } | null {
  let found: ReturnType<typeof placeOf> = null;
  for (const { text, places } of paragraphs) {
    for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + 1)) {
      const [from, to] = [places[at]!, places[at + find.length - 1]! + 1];
      if (found !== null || to - from !== find.length) return null;
      found = { from, to, before: text.slice(Math.max(0, at - AROUND), at), after: text.slice(at + find.length, at + find.length + AROUND) };
    }
  }
  return found;
}

// Only the first tab comes with this call, and only it is ever shown or changed.
const getDocument = ({ app, google }: GoogleAt, id: string): Promise<DocumentNow> => google.json<DocumentNow>(app, `${DOCS}/${encodeURIComponent(id)}`, { maxBytes: READ_BYTES });
const documentState = (document: DocumentNow, audience: readonly string[]): string => hashOf([document.revisionId ?? '', audience]);

// ---- sheets ----

const A1 = /^(?:(?:'(?:[^']|'')+'|[^'!\r\n]+)!)?([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/;
const columnOf = (letters: string): number => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);

/** The size of a range that has both of its ends. */
function sizeOf(range: string): { readonly rows: number; readonly columns: number } | null {
  const [, fromColumn, fromRow, toColumn = fromColumn, toRow = fromRow] = A1.exec(range) ?? [];
  if (!fromColumn || !fromRow) return null;
  const size = { rows: Number(toRow) - Number(fromRow) + 1, columns: columnOf(toColumn!) - columnOf(fromColumn) + 1 };
  return size.rows > 0 && size.columns > 0 ? size : null;
}

type Cells = ReadonlyArray<ReadonlyArray<string | number | boolean>>;
const getCells = async ({ app, google }: GoogleAt, id: string, range: string): Promise<{ readonly range: string; readonly values: Cells }> => {
  const found = await google.json<{ range?: string; values?: Cells }>(app, `${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMULA&majorDimension=ROWS`, { maxBytes: READ_BYTES });
  return { range: found.range ?? range, values: found.values ?? [] };
};

function cellsOf(args: Args, { rows, columns }: { rows: number; columns: number }): Cells {
  const { values } = args;
  const isCell = (cell: unknown): cell is string | number | boolean => (typeof cell === 'string' && cell.length <= CELL_MAX) || typeof cell === 'boolean' || (typeof cell === 'number' && Number.isFinite(cell));
  if (!Array.isArray(values) || values.length !== rows || !values.every((row): row is Array<string | number | boolean> => Array.isArray(row) && row.length === columns && row.every(isCell))) throw new AppRefusal('invalid-arguments');
  return values;
}

/** What the operator reads about a change, made the same way before the question, at the yes and right before the write. */
async function look(at: GoogleAt, operation: string, args: Args): Promise<PreparedToolCall> {
  const file = fileOf(at, args);
  const audience = await audienceOf(at, file.id);
  const common = { file: file.id, name: file.name, account: at.app.account, whoCanOpenIt: audience };
  if (operation === WRITE_SHEET.name) {
    const range = textOf(args, 'range', 300, A1);
    const size = sizeOf(range);
    if (!size) throw new AppRefusal('invalid-arguments');
    if (size.rows * size.columns > CELLS_MAX) throw new AppRefusal('too-large');
    const values = cellsOf(args, size);
    const now = await getCells(at, file.id, range);
    const before = now.values;
    if (JSON.stringify([before, values]).length > CHANGE_MAX * 2) throw new AppRefusal('too-large');
    return { revision: hashOf([now.range, before, audience]), args: { ...common, range: now.range, before, values } };
  }
  const document = await getDocument(at, file.id);
  const revision = documentState(document, audience);
  const paragraphs = paragraphsOf(document.body?.content);
  if (operation === APPEND_DOC.name) {
    return { revision, args: { ...common, before: paragraphs.map(({ text }) => text).join('').trimEnd().slice(-AROUND), text: textOf(args, 'text', CHANGE_MAX) } };
  }
  const find = textOf(args, 'find', CHANGE_MAX);
  const { replace } = args;
  if (typeof replace !== 'string' || replace.length > CHANGE_MAX) throw new AppRefusal('invalid-arguments');
  if (replace === find) throw new AppRefusal('nothing-changed');
  const place = placeOf(paragraphs, find);
  if (!place) throw new AppRefusal('not-one-place');
  return { revision, args: { ...common, textBefore: place.before, find, replace, textAfter: place.after } };
}

const WRITES: Readonly<Record<string, readonly string[]>> = { [EDIT_DOC.name]: ['file', 'find', 'replace'], [APPEND_DOC.name]: ['file', 'text'], [WRITE_SHEET.name]: ['file', 'range', 'values'] };

async function read(at: GoogleAt, operation: string, args: Args): Promise<string> {
  const { app, google } = at;
  if (operation === LIST.name) {
    only(args, []);
    const files = await Promise.all((app.limits.files ?? []).map(async ({ id, name }) => {
      try {
        const now = await getFile(at, id);
        return { file: id, name: now.name ?? name, kind: now.mimeType ?? '', changed: now.modifiedTime ?? '', ...(now.trashed ? { note: 'It is in the trash.' } : {}) };
      } catch (error) {
        if (error instanceof GoogleError && (error.code === 'missing' || error.code === 'refused')) return { file: id, name, note: 'This account cannot open it any more.' };
        throw error;
      }
    }));
    return asText({ files });
  }
  if (operation === READ_SHEET.name) {
    const file = fileOf(at, only(args, ['file', 'range']));
    return cut(asText(await getCells(at, file.id, textOf(args, 'range', 300, ONE_RANGE))), TEXT_MAX);
  }
  const file = fileOf(at, only(args, ['file']));
  if (operation === READ_DOC.name) {
    const document = await getDocument(at, file.id);
    return `${document.title ?? file.name}\n\n${cut(paragraphsOf(document.body?.content).map(({ text }) => text).join(''), TEXT_MAX)}`;
  }
  const { mimeType = '', name = file.name } = await getFile(at, file.id);
  const isGoogles = mimeType.startsWith('application/vnd.google-apps.');
  if (!isGoogles && !/^(?:text\/|application\/(?:json|xml|x-yaml)\b)/.test(mimeType)) throw new AppRefusal('file-not-allowed');
  const url = isGoogles ? `${DRIVE}/files/${encodeURIComponent(file.id)}/export?${new URLSearchParams({ mimeType: mimeType === SHEET ? 'text/csv' : 'text/plain' })}` : `${DRIVE}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
  return `${name}\n\n${cut((await google.bytes(app, url, { maxBytes: READ_BYTES })).toString('utf8'), TEXT_MAX)}`;
}
const ONE_RANGE = /^[^\r\n]+$/;

export const googleFiles: GoogleWork = {
  offers: [LIST, READ, READ_DOC, READ_SHEET, EDIT_DOC, APPEND_DOC, WRITE_SHEET],
  async prepare(at, operation, args) {
    const fields = WRITES[operation];
    return fields ? look(at, operation, only(args, fields)) : null;
  },
  revision: async (at, operation, args) => (WRITES[operation] ? (await look(at, operation, args)).revision : null),
  async call(at, operation, args, effect) {
    if (!WRITES[operation]) return read(at, operation, args);
    const { app, google } = at;
    if (operation === WRITE_SHEET.name) {
      const now = await look(at, operation, args);
      if (now.revision !== effect.revision) throw new GoogleError('changed');
      const range = now.args['range'] as string;
      await google.json(app, `${SHEETS}/${encodeURIComponent(args['file'] as string)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, { method: 'PUT', body: { range, majorDimension: 'ROWS', values: args['values'] } });
      return asText({ file: args['file'], range, written: true });
    }
    const file = fileOf(at, args);
    const document = await getDocument(at, file.id);
    if (!document.revisionId || documentState(document, await audienceOf(at, file.id)) !== effect.revision) throw new GoogleError('changed');
    let requests: readonly object[];
    if (operation === APPEND_DOC.name) requests = [{ insertText: { endOfSegmentLocation: {}, text: textOf(args, 'text', CHANGE_MAX) } }];
    else {
      const place = placeOf(paragraphsOf(document.body?.content), args['find'] as string);
      if (!place) throw new GoogleError('changed');
      const { from, to } = place;
      requests = [{ deleteContentRange: { range: { startIndex: from, endIndex: to } } }, ...(args['replace'] === '' ? [] : [{ insertText: { location: { index: from }, text: args['replace'] } }])];
    }
    await google.json(app, `${DOCS}/${encodeURIComponent(file.id)}:batchUpdate`, { method: 'POST', body: { requests, writeControl: { requiredRevisionId: document.revisionId } } });
    return asText({ file: file.id, changed: true });
  },
  async limits({ app }, value) {
    const files = objectWith(value, ['files'])?.['files'];
    const known = app.limits.files ?? [];
    const ids = Array.isArray(files) ? files.map((file: { id?: unknown } | null) => file?.id) : null;
    if (!ids || ids.length > MANAGED_BOT_APP_LIMIT_MAX || !ids.every((id) => known.some((file) => file.id === id))) return { refused: answer(400, 'invalid-request', 'files can only be taken away here. Choose more of them on the page of Google.') };
    return { patch: { limits: { files: known.filter(({ id }) => ids.includes(id)) } } };
  },
  async test(at) {
    const files = at.app.limits.files ?? [];
    // Without a file nothing else would ask Google whether the sign-in works.
    if (files.length === 0) await at.google.json(at.app, 'https://www.googleapis.com/drive/v3/about?fields=kind');
    const open = (await Promise.all(files.map(({ id }) => pickedFile(at, id)))).filter((file) => file !== null).length;
    return `The sign-in works. ${files.length === 0 ? 'No file is chosen yet.' : `The bot can open ${open} of ${files.length} chosen ${files.length === 1 ? 'file' : 'files'}.`}`;
  },
};
