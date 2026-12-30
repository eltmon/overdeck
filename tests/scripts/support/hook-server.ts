/**
 * PAN-8130: helpers for the tests of the hook program's handlers, which run in this process: a
 * temp OVERDECK_HOME, a server that stands for the dashboard, and the context of one event.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startHookServer } from '../../../scripts/run-hook-fixtures.mjs'
import { createContext, type HookContext, type HookEvent } from '../../../sync-sources/hooks/lib/context.js'

export interface HookRequest {
  path: string
  /** `Bearer <token>`, `internal <token>`, or empty. */
  auth: string
  body: unknown
}

export type HookResponses = Record<string, { status?: number; body?: unknown }>

export interface HookServer {
  url: string
  requests: HookRequest[]
  close: () => Promise<void>
}

export interface HookBench {
  home: string
  /** Answers 200 and `{}` for each path that `responses` does not name. Change it at any time. */
  responses: HookResponses
  server: HookServer
  requests: HookRequest[]
  /** The bodies sent to the heartbeat route, in order. */
  heartbeats: () => Array<Record<string, unknown>>
  context: (event: HookEvent, payload: unknown, env?: NodeJS.ProcessEnv) => Promise<HookContext>
  end: () => Promise<void>
}

/** The environment holds only what a test names: the test itself can run inside a managed session. */
export async function hookBench(): Promise<HookBench> {
  const home = mkdtempSync(join(tmpdir(), 'overdeck hook '))
  const responses: HookResponses = {}
  const server = (await startHookServer(responses)) as HookServer
  return {
    home,
    responses,
    server,
    requests: server.requests,
    heartbeats: () => server.requests.filter(({ path }) => path.endsWith('/heartbeat')).map(({ body }) => body as Record<string, unknown>),
    context: (event, payload, env = {}) => createContext(
      event,
      typeof payload === 'string' ? payload : JSON.stringify(payload),
      { PATH: process.env.PATH, OVERDECK_HOME: home, OVERDECK_DASHBOARD_URL: server.url, ...env },
    ),
    end: async () => {
      await server.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

/** The environment of a claude that `agentId` started itself, beside its own session, which is this process (PAN-7478). */
export function childSessionOf(home: string, agentId: string): NodeJS.ProcessEnv {
  const dir = join(home, 'agents', agentId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'harness-owner'), `launch-1 ${process.pid}\n`)
  return { OVERDECK_AGENT_ID: agentId, OVERDECK_LAUNCH_ID: 'launch-1', CLAUDE_PID: String(process.ppid) }
}

/** An address on which nothing listens. */
export async function deadUrl(): Promise<string> {
  const server = (await startHookServer()) as HookServer
  await server.close()
  return server.url
}
