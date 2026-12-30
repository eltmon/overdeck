/**
 * PAN-8130: the hook programs answer each recorded input of tests/fixtures/hooks as the bash hooks
 * did. The Windows job runs the same fixtures with scripts/run-hook-fixtures.mjs.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildHookBundles, checkBuiltBundles } from '../../scripts/check-hook-bundles.mjs'
import { COVERED_EVENTS, COVERED_PROGRAMS, readHookFixtures, runHookFixture, withoutFixture } from '../../scripts/run-hook-fixtures.mjs'
import { HOOK_EVENTS } from '../../sync-sources/hooks/lib/context.js'

let build: string

beforeAll(() => {
  build = mkdtempSync(join(tmpdir(), 'hook-fixtures-'))
  expect(buildHookBundles(build)).toMatchObject({ ok: true })
}, 120_000)

afterAll(() => {
  rmSync(build, { recursive: true, force: true })
})

describe('the hook programs', () => {
  it('keeps the limits of its size and its imports', () => {
    expect(checkBuiltBundles(build)).toEqual([])
  })

  it('has a recorded input for each event and program, and names one without', () => {
    expect([...COVERED_EVENTS].sort()).toEqual([...HOOK_EVENTS].sort())
    const fixtures = readHookFixtures()
    expect(withoutFixture(fixtures)).toEqual([])
    for (const name of [...COVERED_EVENTS, ...COVERED_PROGRAMS]) {
      expect(withoutFixture(fixtures.filter(({ fixture }) => (fixture.program ?? fixture.event) !== name))).toEqual([name])
    }
  })

  it.each(readHookFixtures().map(({ name, fixture }) => [name, fixture] as const))('%s', async (_name, fixture) => {
    expect(await runHookFixture(fixture, build)).toEqual([])
  }, 30_000)

  it('ends while the cost run after it still waits, because that run holds none of its outputs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'overdeck hook '))
    try {
      const child = spawn(process.execPath, [join(build, 'overdeck-hook.cjs'), 'PostToolUse'], {
        // Longer than the time limit of this test: `close` comes only when nobody holds stdout and stderr.
        env: { PATH: process.env.PATH, OVERDECK_HOME: home, OVERDECK_AGENT_ID: 'agent-pan-1', OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:9', OVERDECK_COST_DELAY_SECONDS: '40' },
      })
      const closed = new Promise((resolve) => child.on('close', resolve))
      child.stdout.resume()
      child.stderr.resume()
      child.stdin.end(JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: {} }))
      expect(await closed).toBe(0)
      expect(readdirSync(join(home, 'costs', 'state'))).toEqual(['s1.pending'])
    } finally {
      // Without its mark, the waiting run ends without a word.
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it('names what differs', async () => {
    const fixture = { event: 'PreToolUse', stdin: {}, expect: { exit: 1, stdout: 'x', requests: [{ path: '/', auth: '', body: {} }], files: { a: '1' } } }
    expect(await runHookFixture(fixture, build)).toEqual([
      'exit code: expected 1, got 0',
      'stdout: expected "x", got ""',
      expect.stringContaining('requests: expected'),
      'file a is missing',
    ])
  }, 30_000)
})
