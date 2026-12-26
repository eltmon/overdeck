/**
 * The pictures inside a tool result (PAN-7375).
 *
 * `pictureBlocks` is the one list that gives each picture its index: the parsers count with it and the
 * picture route serves by it, so index `n` means the same picture in both.
 *
 * `readToolPicture` reads one picture straight from the transcript: the parse cache never holds picture
 * data, and the file that the agent looked at may have changed or be gone.
 */
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ToolPicture } from '@overdeck/contracts';
import { createTranscriptLineSplitter } from '../incremental-transcript-reader.js';
import { lineStartAtOrAfter } from './line-starts.js';
import { OLDER_PAGE_READ_MAX_BYTES } from './tool-result-bounds.js';

export type PictureType = ToolPicture['mediaType'];

export interface PictureBlock {
  readonly mediaType: PictureType;
  /** Base64 (Claude, pi), a data URL or its `[image: png, 412 KB]` placeholder (Codex), or a `blobref:` (Kimi). */
  readonly source: string;
}

const PICTURE_TYPES: Readonly<Record<string, PictureType>> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
};

const DATA_URL_RE = /^data:(image\/[A-Za-z0-9.+-]+);base64,/;
/** What `scrubImageDataUrls` leaves of a data URL. */
const PLACEHOLDER_RE = /^\[image: ([A-Za-z0-9.+-]+), (\d+) KB\]$/;
const BLOBREF_RE = /^blobref:(image\/[A-Za-z0-9.+-]+);/;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function pictureBlock(mediaType: unknown, source: unknown): PictureBlock | null {
  if (typeof mediaType !== 'string' || typeof source !== 'string' || !Object.hasOwn(PICTURE_TYPES, mediaType)) return null;
  return { mediaType: PICTURE_TYPES[mediaType]!, source };
}

function pictureBlockOf(value: unknown): PictureBlock | null {
  const block = record(value);
  if (block?.type === 'image') {
    // pi and Prime Agent put the data on the block; Claude Code puts it in `source`.
    if (block.source === undefined) return pictureBlock(block.mimeType, block.data);
    const source = record(block.source);
    return source?.type === 'base64' ? pictureBlock(source.media_type, source.data) : null;
  }
  if (block?.type === 'input_image' && typeof block.image_url === 'string') {
    const placeholder = PLACEHOLDER_RE.exec(block.image_url);
    return pictureBlock(placeholder ? `image/${placeholder[1]}` : DATA_URL_RE.exec(block.image_url)?.[1], block.image_url);
  }
  if (block?.type === 'image_url') {
    const url = record(block.imageUrl)?.url;
    return typeof url === 'string' ? pictureBlock(BLOBREF_RE.exec(url)?.[1], url) : null;
  }
  return null;
}

/** The PNG, JPEG, GIF and WebP blocks of one tool result content, in order. */
export function pictureBlocks(content: unknown): PictureBlock[] {
  if (!Array.isArray(content)) return [];
  return content.map(pictureBlockOf).filter((block) => block !== null);
}

/** Decoded size without decoding; undefined for a `blobref:`, whose size the transcript does not hold. */
function pictureBytes(source: string): number | undefined {
  if (source.startsWith('blobref:')) return undefined;
  const placeholder = PLACEHOLDER_RE.exec(source);
  if (placeholder) return Number(placeholder[2]) * 1024;
  const length = source.length - (DATA_URL_RE.exec(source)?.[0].length ?? 0);
  const padding = source.endsWith('==') ? 2 : source.endsWith('=') ? 1 : 0;
  return Math.floor((length * 3) / 4) - padding;
}

/** The original pixel size that Claude Code's Read tool writes next to its result. */
function originalSize(toolUseResult: unknown): Pick<ToolPicture, 'width' | 'height'> {
  const dimensions = record(record(record(toolUseResult)?.file)?.dimensions);
  const { originalWidth: width, originalHeight: height } = dimensions ?? {};
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? { width, height } : {};
}

/**
 * What a tool row says about its pictures, never their data; undefined when there are none. The one size
 * in `toolUseResult` cannot be matched to a picture when a result has several, so it is then left out.
 */
export function toolPictures(content: unknown, toolUseResult?: unknown): ToolPicture[] | undefined {
  const blocks = pictureBlocks(content);
  if (blocks.length === 0) return undefined;
  const size = blocks.length === 1 ? originalSize(toolUseResult) : {};
  return blocks.map(({ mediaType, source }) => {
    const bytes = pictureBytes(source);
    return { mediaType, ...(bytes !== undefined ? { bytes } : {}), ...size };
  });
}

// ─── Reading one picture ─────────────────────────────────────────────────────

/** A transcript record or a Kimi blob over this is not served; it is also the linked-machine proxy's limit. */
export const PICTURE_READ_MAX_BYTES = 32 * 1024 * 1024;
/** How long the pictures of the last record stay in memory for the other requests of an opened row. */
const SHARED_READ_MS = 5_000;
const READ_CHUNK_BYTES = 1024 * 1024;
const BLOB_HASH_RE = /^[0-9a-f]{64}$/;
/** The row id of a Codex output without its call: the offset of its record. */
const CODEX_OUTPUT_ROW_RE = /^codex-tool-out-@(\d+)$/;

/** The result content that a transcript record holds for the row `toolUseId`, or null when it has none. */
function resultContentOf(value: unknown, toolUseId: string): { content: unknown } | null {
  const entry = record(value);
  if (entry?.type === 'user') {
    const content = record(entry.message)?.content;
    const block = Array.isArray(content)
      ? content.map(record).find((candidate) => candidate?.type === 'tool_result' && candidate.tool_use_id === toolUseId)
      : undefined;
    return block ? { content: block.content } : null;
  }
  if (entry?.type === 'response_item') {
    const payload = record(entry.payload);
    const matches = payload?.call_id === toolUseId || CODEX_OUTPUT_ROW_RE.test(toolUseId);
    return matches && typeof payload?.type === 'string' && payload.type.endsWith('_output') ? { content: payload.output } : null;
  }
  if (entry?.type === 'message') {
    // The row of a pi result has the id of its record, not of its call.
    const message = record(entry.message);
    return entry.id === toolUseId && message?.role === 'toolResult' ? { content: message.content } : null;
  }
  if (entry?.type === 'context.append_loop_event') {
    const event = record(entry.event);
    return event?.type === 'tool.result' && event.toolCallId === toolUseId ? { content: record(event.result)?.output } : null;
  }
  return null;
}

/**
 * Reads lines from the line start `start` to `end` and returns the pictures of the first result of
 * `toolUseId`. With `firstLineOnly`, only that line is looked at. With `startsAtRow`, a first line that
 * does not name the row ends the read: `start` belongs to something else.
 */
async function scanForPictures(
  handle: FileHandle,
  start: number,
  end: number,
  size: number,
  toolUseId: string,
  mode: 'firstLineOnly' | 'startsAtRow' | 'all',
): Promise<PictureBlock[] | null> {
  let found: PictureBlock[] | null = null;
  let done = false;
  const splitter = createTranscriptLineSplitter(start, (line, { offset }) => {
    if (done) return;
    const first = offset === start;
    const named = mode === 'firstLineOnly' || line.includes(toolUseId);
    if (named && line.length <= PICTURE_READ_MAX_BYTES) {
      try {
        const result = resultContentOf(JSON.parse(line.toString('utf8')), toolUseId);
        if (result) found = pictureBlocks(result.content);
      } catch {
        // A malformed line is skipped, as the parsers skip it.
      }
    }
    done = found !== null || (first && (mode === 'firstLineOnly' || (mode === 'startsAtRow' && !named)));
  });
  const chunk = Buffer.alloc(Math.max(1, Math.min(READ_CHUNK_BYTES, end - start)));
  for (let offset = start; offset < end && !done;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, end - offset), offset);
    if (bytesRead === 0) break;
    splitter.write(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  // The last record of the file may have no newline yet.
  if (!done && end === size) splitter.flushComplete();
  return found;
}

/** The pictures of the row `toolUseId`; `seq`, its byte offset in Claude and Codex transcripts, saves reading the whole file. */
async function findPictures(sessionFile: string, toolUseId: string, seq: number | undefined): Promise<PictureBlock[]> {
  const handle = await open(sessionFile, 'r');
  try {
    const { size } = await handle.stat();
    const isLineStart = async (offset: number) => offset < size && await lineStartAtOrAfter(handle, offset, size) === offset;

    const codexRow = CODEX_OUTPUT_ROW_RE.exec(toolUseId);
    if (codexRow) {
      const offset = Number(codexRow[1]);
      if (!await isLineStart(offset)) return [];
      return await scanForPictures(handle, offset, size, size, toolUseId, 'firstLineOnly') ?? [];
    }
    if (seq !== undefined && await isLineStart(seq)) {
      const found = await scanForPictures(handle, seq, Math.min(size, seq + OLDER_PAGE_READ_MAX_BYTES), size, toolUseId, 'startsAtRow');
      if (found) return found;
    }
    return await scanForPictures(handle, 0, size, size, toolUseId, 'all') ?? [];
  } finally {
    await handle.close();
  }
}

interface SharedRead {
  readonly key: string;
  readonly blocks: Promise<PictureBlock[]>;
  timer?: NodeJS.Timeout;
}

let shared: SharedRead | null = null;

/** An opened row asks for all its pictures at once, so requests for one record share one read. */
function sharedPictures(sessionFile: string, toolUseId: string, seq: number | undefined): Promise<PictureBlock[]> {
  const key = `${sessionFile}\0${toolUseId}`;
  if (shared?.key === key) return shared.blocks;
  clearTimeout(shared?.timer);
  const read: SharedRead = { key, blocks: findPictures(sessionFile, toolUseId, seq) };
  shared = read;
  const drop = (): void => { if (shared === read) shared = null; };
  read.blocks.then((blocks) => {
    // A miss is not kept: the result may be written a moment later.
    if (blocks.length === 0) drop();
    else if (shared === read) read.timer = setTimeout(drop, SHARED_READ_MS).unref();
  }, drop);
  return read.blocks;
}

/** A Kimi blob, from the `blobs` folder beside its wire file. */
async function readBlob(sessionFile: string, source: string): Promise<Buffer | null> {
  const hash = source.slice(source.lastIndexOf(';') + 1);
  if (!BLOB_HASH_RE.test(hash)) return null;
  const handle = await open(join(dirname(sessionFile), 'blobs', hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    return info.isFile() && info.size <= PICTURE_READ_MAX_BYTES ? await handle.readFile() : null;
  } finally {
    await handle.close();
  }
}

/** The type the bytes really have; the declared type is never trusted. */
function sniffPictureType(bytes: Buffer): PictureType | null {
  const head = bytes.toString('latin1', 0, 12);
  if (head.startsWith('\x89PNG')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('GIF8')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
  return null;
}

/** Picture `index` of the row `toolUseId`, or null when the transcript does not have it. */
export async function readToolPicture(
  sessionFile: string,
  { toolUseId, index, seq }: { toolUseId: string; index: number; seq?: number | undefined },
): Promise<{ bytes: Buffer; mediaType: PictureType } | null> {
  try {
    const block = (await sharedPictures(sessionFile, toolUseId, seq))[index];
    if (!block) return null;
    const bytes = block.source.startsWith('blobref:')
      ? await readBlob(sessionFile, block.source)
      : Buffer.from(block.source.slice(DATA_URL_RE.exec(block.source)?.[0].length ?? 0), 'base64');
    const mediaType = bytes && sniffPictureType(bytes);
    return mediaType ? { bytes, mediaType } : null;
  } catch {
    // The transcript or the blob cannot be read.
    return null;
  }
}
