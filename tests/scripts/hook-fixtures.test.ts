/**
 * PAN-8130: the built hook program answers each recorded input of tests/fixtures/hooks as the bash
 * hooks did. The Windows job runs the same fixtures with scripts/run-hook-fixtures.mjs.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildHookBundles, checkBuiltBundles } from '../../scripts/check-hook-bundles.mjs'
import { readHookFixtures, runHookFixture } from '../../scripts/run-hook-fixtures.mjs'

let build: string

beforeAll(() => {
  build = mkdtempSync(join(tmpdir(), 'hook-fixtures-'))
  expect(buildHookBundles(build)).toMatchObject({ ok: true })
}, 120_000)

afterAll(() => {
  rmSync(build, { recursive: true, force: true })
})

describe('the built hook program', () => {
  it('keeps the limits of its size and its imports', () => {
    expect(checkBuiltBundles(build)).toEqual([])
  })

  it.each(readHookFixtures().map(({ name, fixture }) => [name, fixture] as const))('%s', async (_name, fixture) => {
    expect(await runHookFixture(fixture, join(build, 'overdeck-hook.cjs'))).toEqual([])
  }, 30_000)

  it('names what differs', async () => {
    const fixture = { event: 'PreToolUse', stdin: {}, expect: { exit: 1, stdout: 'x', requests: [{ path: '/', auth: '', body: {} }], files: { a: '1' } } }
    expect(await runHookFixture(fixture, join(build, 'overdeck-hook.cjs'))).toEqual([
      'exit code: expected 1, got 0',
      'stdout: expected "x", got ""',
      expect.stringContaining('requests: expected'),
      'file a is missing',
    ])
  }, 30_000)
})
