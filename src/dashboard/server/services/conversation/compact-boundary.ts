import { open, stat, type FileHandle } from 'node:fs/promises';
import { MAX_FALLBACK_BYTES, MAX_READ_BYTES } from './types.js';

// ─── Compact boundary offset cache ───────────────────────────────────────────

/**
 * In-memory cache mapping JSONL file path → last compact_boundary byte offset
 * and the byte offset up to which we've scanned complete lines.
 * Persists across requests so we don't re-scan the entire file each time.
 */
const COMPACT_OFFSET_CACHE_MAX = 100;
interface CompactOffsetEntry {
  /** Inode the offsets belong to: a rewritten file (new inode) is searched again (PAN-5812). */
  ino: number;
  boundaryOffset: number;
  scannedUpTo: number;
}
const compactOffsetCache = new Map<string, CompactOffsetEntry>();

export function __resetCompactBoundaryCacheForTests(): void {
  compactOffsetCache.clear();
}

function setCompactOffsetCache(sessionFile: string, value: CompactOffsetEntry): void {
  compactOffsetCache.set(sessionFile, value);
  if (compactOffsetCache.size > COMPACT_OFFSET_CACHE_MAX) {
    const firstKey = compactOffsetCache.keys().next().value;
    if (firstKey !== undefined) {
      compactOffsetCache.delete(firstKey);
    }
  }
}

const BOUNDARY_MARKER = Buffer.from('"compact_boundary"');
const BACKWARD_SCAN_BLOCK_BYTES = 1024 * 1024;
const LINE_READ_BYTES = 64 * 1024;

/** The whole line that holds byte `at`, or null when it is longer than MAX_READ_BYTES on either side. */
async function lineAround(handle: FileHandle, at: number, size: number): Promise<{ start: number; text: string } | null> {
  for (let reach = LINE_READ_BYTES; ; reach = Math.min(reach * 2, MAX_READ_BYTES)) {
    const from = Math.max(0, at - reach);
    const buf = Buffer.alloc(Math.min(size, at + reach) - from);
    const { bytesRead } = await handle.read(buf, 0, buf.length, from);
    const bytes = buf.subarray(0, bytesRead);
    const before = at === from ? -1 : bytes.lastIndexOf(0x0a, at - from - 1);
    const after = bytes.indexOf(0x0a, at - from);
    if ((before !== -1 || from === 0) && (after !== -1 || from + bytesRead >= size)) {
      return { start: from + before + 1, text: bytes.toString('utf-8', before + 1, after === -1 ? bytesRead : after) };
    }
    if (reach === MAX_READ_BYTES) return null;
  }
}

/**
 * PAN-7155: the last boundary, searched from the end of the file, so a cold lookup reads back to the
 * boundary instead of parsing the whole transcript. Only a line that holds the marker is decoded.
 */
async function scanBackForBoundary(handle: FileHandle, size: number): Promise<number> {
  const overlap = BOUNDARY_MARKER.length - 1;
  const block = Buffer.alloc(BACKWARD_SCAN_BLOCK_BYTES + overlap);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - BACKWARD_SCAN_BLOCK_BYTES);
    // Overlap the block read before, so a marker across the edge is found.
    const { bytesRead } = await handle.read(block, 0, Math.min(size, end + overlap) - start, start);
    const bytes = block.subarray(0, bytesRead);
    for (let hit = bytes.lastIndexOf(BOUNDARY_MARKER); hit !== -1; hit = hit === 0 ? -1 : bytes.lastIndexOf(BOUNDARY_MARKER, hit - 1)) {
      const line = await lineAround(handle, start + hit, size);
      try {
        const entry = line ? JSON.parse(line.text) as { type?: unknown; subtype?: unknown } | null : null;
        if (line && entry?.type === 'system' && entry.subtype === 'compact_boundary') return line.start;
      } catch { /* the marker is inside an incomplete or invalid line */ }
    }
    end = start;
  }
  return 0;
}

/**
 * Find the byte offset of the last `compact_boundary` system entry in a JSONL file.
 *
 * Uses an in-memory cache keyed by file path. When the file grows beyond
 * the cached scan position, only the new portion is scanned; a shrink or a new
 * inode (the path was rewritten) searches again from the end of the file. Returns 0 if no boundary found.
 */
export async function findLastCompactBoundary(sessionFile: string): Promise<number> {
  const fileStats = await stat(sessionFile);
  const fileSize = fileStats.size;
  const ino = fileStats.ino;

  const stored = compactOffsetCache.get(sessionFile);
  const cached = stored && stored.ino === ino ? stored : undefined;

  // If file hasn't grown since last scan, return cached offset without reading
  if (cached && cached.scannedUpTo === fileSize) {
    return cached.boundaryOffset;
  }

  // No cache, a new inode or the file shrank — search from the end
  if (!cached || fileSize < cached.scannedUpTo) {
    const fh = await open(sessionFile, 'r');
    let lastBoundaryOffset: number;
    try {
      lastBoundaryOffset = await scanBackForBoundary(fh, fileSize);
    } finally {
      await fh.close();
    }
    setCompactOffsetCache(sessionFile, { ino, boundaryOffset: lastBoundaryOffset, scannedUpTo: fileSize });
    return lastBoundaryOffset;
  }

  // File grew — read only the new portion, respecting complete-line boundaries
  const newBytes = fileSize - cached.scannedUpTo;
  const toRead = Math.min(newBytes, MAX_READ_BYTES);
  const fh = await open(sessionFile, 'r');
  try {
    let buf: Buffer;
    let bytesRead: number;
    try {
      buf = Buffer.alloc(toRead);
      const result = await fh.read(buf, 0, toRead, cached.scannedUpTo);
      bytesRead = result.bytesRead;
    } catch {
      setCompactOffsetCache(sessionFile, { ino, boundaryOffset: cached.boundaryOffset, scannedUpTo: fileSize });
      return cached.boundaryOffset;
    }

    let scanBytes = 0;
    if (bytesRead > 0) {
      const lastNewline = buf.lastIndexOf('\n', bytesRead - 1);
      if (lastNewline !== -1) {
        scanBytes = lastNewline + 1;
      } else if (cached.scannedUpTo + bytesRead < fileSize) {
        // No newline in chunk and more file remains — read to EOF, capped
        const remaining = Math.min(fileSize - cached.scannedUpTo, MAX_FALLBACK_BYTES);
        const fullBuf = Buffer.alloc(remaining);
        let fullBytesRead: number;
        try {
          const result = await fh.read(fullBuf, 0, remaining, cached.scannedUpTo);
          fullBytesRead = result.bytesRead;
        } catch {
          setCompactOffsetCache(sessionFile, { ino, boundaryOffset: cached.boundaryOffset, scannedUpTo: fileSize });
          return cached.boundaryOffset;
        }
        const fullLastNewline = fullBuf.lastIndexOf('\n', fullBytesRead - 1);
        if (fullLastNewline !== -1) {
          scanBytes = fullLastNewline + 1;
          buf = fullBuf;
        } else {
          // No newline even at EOF — don't scan partial trailing line
          setCompactOffsetCache(sessionFile, { ino, boundaryOffset: cached.boundaryOffset, scannedUpTo: fileSize });
          return cached.boundaryOffset;
        }
      } else {
        // At EOF with no newline — don't scan partial trailing line
        setCompactOffsetCache(sessionFile, { ino, boundaryOffset: cached.boundaryOffset, scannedUpTo: fileSize });
        return cached.boundaryOffset;
      }
    }

    const text = buf.toString('utf-8', 0, scanBytes);

    let lastBoundaryOffset = cached.boundaryOffset;
    let bytePos = cached.scannedUpTo;
    const lines = text.split('\n');
    for (const line of lines) {
      if (line.trim()) {
        try {
          const cleanLine = line.replace(/\r$/, '');
          const entry = JSON.parse(cleanLine);
          if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
            lastBoundaryOffset = bytePos;
          }
        } catch { /* skip invalid lines */ }
      }
      bytePos += Buffer.byteLength(line, 'utf-8') + 1; // +1 for \n
    }

    setCompactOffsetCache(sessionFile, { ino, boundaryOffset: lastBoundaryOffset, scannedUpTo: cached.scannedUpTo + scanBytes });
    return lastBoundaryOffset;
  } finally {
    await fh.close();
  }
}
