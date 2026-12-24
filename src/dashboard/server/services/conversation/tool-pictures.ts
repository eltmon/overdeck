/**
 * The pictures inside a tool result (PAN-7375).
 *
 * `pictureBlocks` is the one list that gives each picture its index: the parsers count with it and the
 * picture route serves by it, so index `n` means the same picture in both.
 */
import type { ToolPicture } from '@overdeck/contracts';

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
