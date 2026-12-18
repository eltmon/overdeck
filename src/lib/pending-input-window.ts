// PAN-6682 — read an aligned window from the tail of a transcript, starting
// at a complete line, so a later chunked scan can resume from `start`.
import { open, readFile } from 'fs/promises'

export const PENDING_INPUT_WINDOW_BYTES = 512_000

export interface PendingInputWindow {
  readonly text: string
  readonly start: number
}

/**
 * Read the last `windowBytes` of a file of size `size`, aligned to the start
 * of a complete JSONL line. When the window boundary falls inside a line,
 * that partial line is dropped and `start` points at the next line.
 */
export async function readPendingInputWindow(
  path: string,
  size: number,
  windowBytes: number = PENDING_INPUT_WINDOW_BYTES,
): Promise<PendingInputWindow> {
  const raw = Math.max(0, size - windowBytes)
  if (raw === 0) {
    const text = await readFile(path, 'utf8')
    return { text, start: 0 }
  }
  const length = size - (raw - 1)
  const handle = await open(path, 'r')
  try {
    const buf = Buffer.alloc(length)
    await handle.read(buf, 0, length, raw - 1)
    const idx = buf.indexOf(0x0a)
    if (idx === -1) return { text: '', start: size }
    return { text: buf.subarray(idx + 1).toString('utf8'), start: raw - 1 + idx + 1 }
  } finally {
    await handle.close()
  }
}
