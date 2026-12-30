/**
 * GET /api/workspaces/:issueId/stack-logs keeps the logs of the other containers
 * when one `docker logs` fails (PAN-7972).
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { Effect, Fiber } from 'effect'
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { eventually } from '../../../../../../tests/helpers/eventually.js'
import { _resetInternalTokenCacheForTests } from '../../../../../lib/internal-token.js'
import { getOverdeckHome } from '../../../../../lib/paths.js'
import { _resetDashboardSessionTokenForTests } from '../../dashboard-auth.js'
import { uatStackActionRouteLayer } from '../uat-stack-actions.js'

const mocks = vi.hoisted(() => ({
  execFileAsync: vi.fn(),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const kCustom = Symbol.for('nodejs.util.promisify.custom')
  function execFile(): never {
    throw new Error('execFile is only called through promisify in uat-stack-actions.ts')
  }
  (execFile as unknown as Record<symbol, unknown>)[kCustom] = (...args: unknown[]) => mocks.execFileAsync(...args)
  return { ...actual, spawn: vi.fn(), execFile }
})

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: () => true,
}))

vi.mock('../../../../../lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
}))

vi.mock('../../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => null,
  getProjectSync: () => null,
}))

vi.mock('../../../../../lib/issue-project-path.js', () => ({ issueProjectPath: () => '/project', issueProjectConfig: () => null }))
vi.mock('../../../../../lib/issue-home.js', () => ({ requireIssueHome: () => null, requireIssueProjectPath: () => '/project' }))

vi.mock('../../../../../lib/workspace/rebuild-stack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/workspace/rebuild-stack.js')>()),
  composeProjectNameForWorkspace: () => 'overdeck-feature-pan-1',
}))

vi.mock('../../workspace-wake.js', () => ({
  requestWorkspaceWake: vi.fn(),
}))

const NAMES = ['pan-1-api-1', 'pan-1-db-1', 'pan-1-web-1']

/** Fake docker: `ps` lists NAMES, `logs <name>` answers per container. */
function fakeDocker(logs: (name: string) => Promise<{ stdout: string; stderr: string }>) {
  mocks.execFileAsync.mockImplementation((_command: string, args: string[]) =>
    args[0] === 'ps'
      ? Promise.resolve({ stdout: `${NAMES.join('\n')}\n`, stderr: '' })
      : logs(args[args.length - 1]!),
  )
}

const logCalls = () => mocks.execFileAsync.mock.calls.filter(([, args]) => (args as string[])[0] === 'logs')

function stackLogsEffect() {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/workspaces/PAN-1/stack-logs', {
    headers: { 'x-overdeck-internal-token': 'test-dashboard-token' },
  }))
  return Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(uatStackActionRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ),
  )
}

async function getStackLogs(): Promise<{ status: number; body: any }> {
  const response = await Effect.runPromise(stackLogsEffect())
  const responseBody = response.body as { body?: Uint8Array } | null
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}'
  return { status: response.status, body: JSON.parse(text) }
}

describe('GET /api/workspaces/:issueId/stack-logs', () => {
  beforeEach(() => {
    process.env.OVERDECK_INTERNAL_TOKEN = 'test-dashboard-token'
    rmSync(join(getOverdeckHome(), 'internal-token'), { force: true })
    _resetInternalTokenCacheForTests()
    _resetDashboardSessionTokenForTests()
    mocks.execFileAsync.mockReset()
  })

  afterEach(() => {
    delete process.env.OVERDECK_INTERNAL_TOKEN
    _resetInternalTokenCacheForTests()
    _resetDashboardSessionTokenForTests()
    vi.restoreAllMocks()
  })

  it('keeps the other containers when docker logs fails for one', async () => {
    fakeDocker((name) => name === 'pan-1-db-1'
      ? Promise.reject(new Error('Command failed: docker logs pan-1-db-1'))
      : Promise.resolve({ stdout: `${name} line\n`, stderr: '' }))

    const { status, body } = await getStackLogs()

    expect(status).toBe(200)
    expect(body.logs).toBe([
      '--- pan-1-api-1 ---\npan-1-api-1 line',
      '--- pan-1-db-1 ---\nCommand failed: docker logs pan-1-db-1',
      '--- pan-1-web-1 ---\npan-1-web-1 line',
    ].join('\n\n'))
  })

  it('answers 500 when docker cannot list the containers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.execFileAsync.mockRejectedValue(new Error('Cannot connect to the Docker daemon'))

    const { status, body } = await getStackLogs()

    expect(status).toBe(500)
    expect(body.success).toBeUndefined()
    expect(logCalls()).toHaveLength(0)
  })

  it('an interrupted request reads no further container', async () => {
    let rejectLogs: (error: Error) => void = () => {}
    fakeDocker(() => new Promise((_resolve, reject) => { rejectLogs = reject }))

    const fiber = Effect.runFork(stackLogsEffect())
    await eventually(() => expect(logCalls()).toHaveLength(1))
    await Effect.runPromise(Fiber.interrupt(fiber))
    rejectLogs(new Error('too late'))
    await new Promise((resolve) => setImmediate(resolve))

    expect(logCalls()).toHaveLength(1)
  })
})
