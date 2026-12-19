import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readPendingInputWindow } from '../pending-input-window.js'

describe('readPendingInputWindow (PAN-6682)', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pending-input-window-'))
    file = join(dir, 'session.jsonl')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('ac1: returns the whole file and start 0 when the file is smaller than windowBytes', async () => {
    const content = '{"a":1}\n{"b":2}\n'
    writeFileSync(file, content, 'utf8')
    const size = Buffer.byteLength(content, 'utf8')
    const result = await readPendingInputWindow(file, size, 100_000)
    expect(result).toEqual({ text: content, start: 0 })
  })

  it('ac2: when the boundary falls inside a line, start points past that line\'s newline and text begins with the next complete line', async () => {
    const line0 = '0123456789\n' // 11 bytes
    const line1 = 'abcdefghij\n' // 11 bytes, spans [11, 22)
    const line2 = 'ABCDEFGHIJ\n' // 11 bytes, spans [22, 33)
    const content = line0 + line1 + line2
    writeFileSync(file, content, 'utf8')
    const size = Buffer.byteLength(content, 'utf8')
    const raw = 15 // inside line1
    const windowBytes = size - raw
    const result = await readPendingInputWindow(file, size, windowBytes)
    expect(result).toEqual({ text: line2, start: 22 })
  })

  it('ac2: when the boundary falls exactly on a line start, start equals it', async () => {
    const line0 = '0123456789\n' // 11 bytes
    const line1 = 'abcdefghij\n' // 11 bytes
    const line2 = 'ABCDEFGHIJ\n' // 11 bytes, starts at 22
    const content = line0 + line1 + line2
    writeFileSync(file, content, 'utf8')
    const size = Buffer.byteLength(content, 'utf8')
    const raw = 22 // exactly the start of line2
    const windowBytes = size - raw
    const result = await readPendingInputWindow(file, size, windowBytes)
    expect(result).toEqual({ text: line2, start: 22 })
  })

  it('ac3: every retained line round-trips through JSON.parse when the cut splits a multi-byte character in the dropped line', async () => {
    const line0 = `${JSON.stringify({ a: 1 })}\n`
    const prefix = Buffer.from('{"msg":"', 'utf8')
    const emoji = Buffer.from('🎉', 'utf8')
    const suffix = Buffer.from('"}\n', 'utf8')
    const emojiLineBuf = Buffer.concat([prefix, emoji, emoji, emoji, suffix])
    const line2 = `${JSON.stringify({ b: 2 })}\n`
    const contentBuf = Buffer.concat([
      Buffer.from(line0, 'utf8'),
      emojiLineBuf,
      Buffer.from(line2, 'utf8'),
    ])
    writeFileSync(file, contentBuf)
    const size = contentBuf.length
    const line0Bytes = Buffer.byteLength(line0, 'utf8')
    // Land 2 bytes into the second emoji's 4-byte UTF-8 run — a continuation
    // byte, never 0x0A, so the emoji line's own newline is still what's found.
    const offsetWithinEmojiLine = prefix.length + emoji.length + 2
    const raw = line0Bytes + offsetWithinEmojiLine
    const windowBytes = size - raw
    const result = await readPendingInputWindow(file, size, windowBytes)
    const kept = result.text.split('\n').filter((l) => l.trim())
    expect(kept).toHaveLength(1)
    expect(JSON.parse(kept[0])).toEqual({ b: 2 })
  })

  it('ac4: rejects for a missing path', async () => {
    await expect(readPendingInputWindow(join(dir, 'missing.jsonl'), 100, 10)).rejects.toThrow()
  })
})
