import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { linearAuthEvents } from '../../../sync-sources/hooks/lib/linear-mcp-auth.js'
import { postToolUse } from '../../../sync-sources/hooks/events/post-tool-use.js'
import { postToolUseFailure } from '../../../sync-sources/hooks/events/post-tool-use-failure.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

const AGENT = 'agent-min-852'
const required = (authUrl: string | null) => ({ kind: 'linear_mcp_auth_required', authUrl })
const HEALTHY = { kind: 'linear_mcp_auth_healthy' }

let bench: HookBench
let mark: string
beforeEach(async () => {
  bench = await hookBench()
  mark = join(bench.home, 'agents', AGENT, 'linear-mcp-auth-pending')
  mkdirSync(dirname(mark), { recursive: true })
})
afterEach(() => bench.end())

const answered = async (tool: string, tool_response: unknown) => linearAuthEvents(await bench.context('PostToolUse', { tool_name: tool, tool_response }), AGENT)
const failed = async (error: string) => linearAuthEvents(await bench.context('PostToolUseFailure', { tool_name: 'mcp__linear__get_issue', error }), AGENT)

describe('a Linear call that needs a sign-in (PAN-2997)', () => {
  it.each([
    ['of the hosted server', 'https://mcp.linear.app/authorize?response_type=code&state=abc&redirect_uri=http%3A%2F%2Flocalhost%3A3118%2Fcallback'],
    ['of the old form', 'https://linear.app/oauth/authorize?client_id=test&state=abc'],
  ])('sends the address %s, also from an answer that is no plain text', async (_name, url) => {
    const text = `Ask the user to open this URL:\n\n${url}\n\nOnce they complete the flow, the tools work.`
    expect(await answered('mcp__linear__authenticate', text)).toEqual([required(url)])
    expect(await answered('mcp__linear__authenticate', [{ type: 'text', text }])).toEqual([required(url)])
    expect(existsSync(mark)).toBe(true)
  })

  it('sends no address when the answer has none', async () => {
    expect(await answered('mcp__linear__authenticate', 'Try again later')).toEqual([required(null)])
  })

  it('is seen in a failed call and in an answer that calls itself an error', async () => {
    const fired = { kind: 'hook_fired', hookName: 'PostToolUseFailure', tool: 'mcp__linear__get_issue' }
    expect(await failed('MCP error 401: Unauthorized')).toEqual([fired, required(null)])
    expect(await failed('MCP error -40: issue MIN-401 not found')).toEqual([fired])
    expect(await answered('mcp__linear__list_issues', { isError: true, error: '401: not authenticated' })).toEqual([required(null)])
  })
})

describe('a Linear call that works', () => {
  const issues = { issues: [{ identifier: 'MIN-401', title: 'Retry after a 401 response' }, { title: 'Mark tokens unauthorized' }] }

  it('closes an open sign-in once, whatever its issues say', async () => {
    writeFileSync(mark, '')
    expect(await answered('mcp__linear__list_issues', issues)).toEqual([HEALTHY])
    expect(existsSync(mark)).toBe(false)
    expect(await answered('mcp__linear__list_issues', issues)).toEqual([])
  })

  it('says nothing for another tool', async () => {
    writeFileSync(mark, '')
    expect(await answered('mcp__other__authenticate', 'unauthorized')).toEqual([])
    expect(existsSync(mark)).toBe(true)
  })
})

it('both events send it after the activity of the call', async () => {
  const env = { OVERDECK_AGENT_ID: AGENT }
  await postToolUse(await bench.context('PostToolUse', { tool_name: 'mcp__linear__authenticate', tool_response: '' }, env))
  await postToolUseFailure(await bench.context('PostToolUseFailure', { tool_name: 'mcp__linear__get_issue', error: 'not found' }, env))
  expect(bench.heartbeats().map(({ kind }) => kind)).toEqual(['activity', 'linear_mcp_auth_required', 'hook_fired'])
})
