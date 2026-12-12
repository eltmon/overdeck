/**
 * PAN-6440: a transcript read that fails is answered with the empty scan and never cached, so the
 * next scan of the unchanged file reads it again.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const failing = vi.hoisted(() => ({ path: null as string | null }))

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      if (failing.path !== null && args[0] === failing.path) {
        failing.path = null
        return Promise.reject(new Error('EIO: transient read failure'))
      }
      return actual.readFile(...args)
    }) as typeof actual.readFile,
  }
})

import { scanPendingInputs } from '../agent-enrichment.js'
import { _resetPendingInputsCacheForTests } from '../pending-inputs-cache.js'

describe('scanPendingInputs cache after a failed read (PAN-6440)', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    _resetPendingInputsCacheForTests()
    dir = mkdtempSync(join(tmpdir(), 'scan-cache-fail-'))
    file = join(dir, 'session.jsonl')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('does not cache the empty result of a failed read', async () => {
    writeFileSync(file, JSON.stringify({
      timestamp: '2026-05-26T01:00:00Z',
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: { questions: [{ question: 'pick one', header: 'Choice', multiSelect: false, options: [{ label: 'A', description: 'a' }] }] } }] },
    }) + '\n')
    failing.path = file
    expect((await scanPendingInputs(file)).askUserQuestions).toHaveLength(0)
    expect((await scanPendingInputs(file)).askUserQuestions.map(q => q.toolId)).toEqual(['t1'])
  })
})
