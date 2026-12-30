/** PAN-7478: a claude that an agent starts from its own shell has the agent's id, and must not speak for it. */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const starts = vi.hoisted(() => vi.fn(() => ({ on: () => undefined, unref: () => undefined })))
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<object>()), spawn: starts }))

import { postToolUse } from '../../../sync-sources/hooks/events/post-tool-use.js'
import { postToolUseFailure } from '../../../sync-sources/hooks/events/post-tool-use-failure.js'
import { notification } from '../../../sync-sources/hooks/events/notification.js'
import { permissionRequest } from '../../../sync-sources/hooks/events/permission-request.js'
import { postCompact } from '../../../sync-sources/hooks/events/post-compact.js'
import { preCompact } from '../../../sync-sources/hooks/events/pre-compact.js'
import { sessionStart } from '../../../sync-sources/hooks/events/session-start.js'
import { stop } from '../../../sync-sources/hooks/events/stop.js'
import { userPromptSubmit } from '../../../sync-sources/hooks/events/user-prompt-submit.js'
import type { HookEvent, HookHandler } from '../../../sync-sources/hooks/lib/context.js'
import { childSessionOf, hookBench, type HookBench } from '../support/hook-server.js'

const AGENT = 'agent-pan-1'

let bench: HookBench
beforeEach(async () => {
  bench = await hookBench()
  starts.mockClear()
})
afterEach(() => bench.end())

const SILENT: ReadonlyArray<[HookEvent, HookHandler]> = [
  ['PostToolUse', postToolUse], ['PostToolUseFailure', postToolUseFailure], ['Stop', stop], ['SessionStart', sessionStart],
  ['UserPromptSubmit', userPromptSubmit], ['Notification', notification], ['PreCompact', preCompact],
  ['PostCompact', postCompact], ['PermissionRequest', permissionRequest],
]

it.each(SILENT)('%s of a child session sends and prints nothing, and leaves the files of the agent alone', async (event, handler) => {
  const env = childSessionOf(bench.home, AGENT)
  const payload = { session_id: 'child', tool_name: 'mcp__linear__get_issue', tool_input: {}, error: '401', prompt: 'hi', message: 'needs your permission', source: 'compact', transcript_path: '/p/child.jsonl' }
  expect(await handler(await bench.context(event, payload, env))).toBeUndefined()
  expect(bench.requests).toEqual([])
  expect(readdirSync(join(bench.home, 'agents', AGENT))).toEqual(['harness-owner'])
})

it('its tool calls still record what they cost', async () => {
  await postToolUse(await bench.context('PostToolUse', { session_id: 'child', tool_name: 'Bash' }, childSessionOf(bench.home, AGENT)))
  expect(starts).toHaveBeenCalledOnce()
  expect(existsSync(join(bench.home, 'costs', 'state', 'child.pending'))).toBe(true)
})
