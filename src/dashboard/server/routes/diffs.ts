/**
 * Diff routes — turn diff summaries and unified diff computation
 *
 * GET /api/agents/:agentId/diffs          — all turn diff summaries
 * GET /api/agents/:agentId/diffs/:turnId  — unified diff for a specific turn; with
 *                                          ?filesOnly=1, the turn's full file list and no
 *                                          patch (a summary's files are capped at 50, PAN-6483)
 * GET /api/agents/:agentId/diffs/full     — full thread diff (all turns combined)
 * GET /api/agents/:agentId/diffs/vs-main  — workspace vs the project's default branch (three-dot)
 */

import { Effect, Layer } from 'effect'
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http'
import { jsonResponse } from '../http-helpers.js'
import { ReadModelService } from '../read-model.js'
import { getEventStore } from '../event-store.js'
import { capTurnDiffFiles } from '../services/domain-services.js'
import {
  captureCheckpoint,
  diffCheckpoints,
  diffCheckpointFiles,
  listCheckpoints,
} from '../../../lib/checkpoint/checkpoint-manager.js'
import { diffVsDefaultBranch } from '../../../lib/checkpoint/vs-default-branch.js'
import { diffOptionsFromSearchParams } from '../../../lib/diffs/diff-output.js'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function validateOrigin(request: { headers: Record<string, string | string[] | undefined> }): { ok: boolean; error?: string } {
  const origin = request.headers['origin']
  if (origin && typeof origin === 'string' && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
    return { ok: false, error: 'Invalid origin' }
  }
  return { ok: true }
}

// ─── Route: GET /api/agents/:agentId/diffs ────────────────────────────────────

const getDiffsRoute = HttpRouter.add(
  'GET',
  '/api/agents/:agentId/diffs',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const originCheck = validateOrigin(request)
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 })
    }

    const params = yield* HttpRouter.params
    const agentId = params.agentId
    if (!agentId) {
      return jsonResponse({ error: 'agentId required' }, { status: 400 })
    }
    const readModel = yield* ReadModelService

    return yield* Effect.promise(async () => {
      try {
        const snapshot = await Effect.runPromise(readModel.getSnapshot)
        const agent = (snapshot.agents as any[]).find((a: any) => a.id === agentId)
        if (!agent) {
          return jsonResponse({ error: 'Agent not found' }, { status: 404 })
        }

        const workspace: string | null = agent.workspace ?? null
        const summaries = await Effect.runPromise(readModel.getTurnDiffSummaries(agentId))

        let checkpointTurns: string[] = []
        if (workspace) {
          try {
            checkpointTurns = await Effect.runPromise(listCheckpoints(workspace, agentId))
          } catch {
            // Workspace might not exist yet
          }
        }

        return jsonResponse({ agentId, summaries, checkpointTurns })
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        console.error('[diffs] list diffs failed:', msg)
        return jsonResponse({ error: 'Internal server error' }, { status: 500 })
      }
    })
  }),
)

// ─── Route: GET /api/agents/:agentId/diffs/:turnId ────────────────────────────

/**
 * The turn diff body once the agent's workspace is known. With `filesOnly`
 * (PAN-6483) it returns the turn's full file list and computes no patch; the
 * Diff panel asks for it when a summary's file list was capped. Otherwise it
 * returns the unified diff, optionally for one file.
 */
export async function readTurnDiffResponse(input: {
  workspace: string
  agentId: string
  turnId: string
  filePath?: string
  filesOnly: boolean
  diffOptions: ReturnType<typeof diffOptionsFromSearchParams>
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { workspace, agentId, turnId, diffOptions } = input
  const checkpoints = await Effect.runPromise(listCheckpoints(workspace, agentId))
  const turnIdx = checkpoints.indexOf(turnId)
  if (turnIdx < 0) {
    return { status: 404, body: { error: 'Checkpoint not found' } }
  }
  const fromTurnId = turnIdx > 0 ? checkpoints[turnIdx - 1]! : turnId
  if (input.filesOnly) {
    const files = await Effect.runPromise(diffCheckpointFiles(workspace, agentId, fromTurnId, turnId, diffOptions))
    return { status: 200, body: { agentId, turnId, fromTurnId, files } }
  }
  const diff = await Effect.runPromise(diffCheckpoints(workspace, agentId, fromTurnId, turnId, input.filePath, diffOptions))
  return { status: 200, body: { agentId, turnId, fromTurnId, diff } }
}

const getTurnDiffRoute = HttpRouter.add(
  'GET',
  '/api/agents/:agentId/diffs/:turnId',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const originCheck = validateOrigin(request)
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 })
    }

    const params = yield* HttpRouter.params
    const agentId = params.agentId
    const turnId = params.turnId
    if (!agentId || !turnId) {
      return jsonResponse({ error: 'agentId and turnId required' }, { status: 400 })
    }
    const readModel = yield* ReadModelService

    return yield* Effect.promise(async () => {
      try {
        const snapshot = await Effect.runPromise(readModel.getSnapshot)
        const agent = (snapshot.agents as any[]).find((a: any) => a.id === agentId)
        if (!agent) {
          return jsonResponse({ error: 'Agent not found' }, { status: 404 })
        }

        const workspace: string | null = agent.workspace ?? null
        if (!workspace) {
          return jsonResponse({ error: 'Agent has no workspace' }, { status: 400 })
        }

        const url = new URL(request.url, 'http://localhost')
        const { status, body } = await readTurnDiffResponse({
          workspace,
          agentId,
          turnId,
          filePath: url.searchParams.get('file') ?? undefined,
          filesOnly: url.searchParams.get('filesOnly') === '1',
          diffOptions: diffOptionsFromSearchParams(url.searchParams),
        })
        return jsonResponse(body, { status })
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        console.error('[diffs] get turn diff failed:', msg)
        return jsonResponse({ error: 'Internal server error' }, { status: 500 })
      }
    })
  }),
)

// ─── Route: GET /api/agents/:agentId/diffs/full ──────────────────────────────

const getFullDiffRoute = HttpRouter.add(
  'GET',
  '/api/agents/:agentId/diffs/full',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const originCheck = validateOrigin(request)
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 })
    }

    const params = yield* HttpRouter.params
    const agentId = params.agentId
    if (!agentId) {
      return jsonResponse({ error: 'agentId required' }, { status: 400 })
    }
    const readModel = yield* ReadModelService

    return yield* Effect.promise(async () => {
      try {
        const snapshot = await Effect.runPromise(readModel.getSnapshot)
        const agent = (snapshot.agents as any[]).find((a: any) => a.id === agentId)
        if (!agent) {
          return jsonResponse({ error: 'Agent not found' }, { status: 404 })
        }

        const workspace: string | null = agent.workspace ?? null
        if (!workspace) {
          return jsonResponse({ error: 'Agent has no workspace' }, { status: 400 })
        }

        const checkpoints = await Effect.runPromise(listCheckpoints(workspace, agentId))
        if (checkpoints.length < 2) {
          return jsonResponse({ agentId, diff: '', files: [], turnCount: checkpoints.length })
        }

        const firstTurn = checkpoints[0]!
        const lastTurn = checkpoints[checkpoints.length - 1]!
        const url = new URL(request.url, 'http://localhost')
        const filePath = url.searchParams.get('file') ?? undefined
        const diffOptions = diffOptionsFromSearchParams(url.searchParams)
        const files = await Effect.runPromise(diffCheckpointFiles(workspace, agentId, firstTurn, lastTurn, diffOptions))
        const diff = filePath ? await Effect.runPromise(diffCheckpoints(workspace, agentId, firstTurn, lastTurn, filePath, diffOptions)) : undefined

        return jsonResponse({
          agentId,
          fromTurnId: firstTurn,
          toTurnId: lastTurn,
          ...(diff !== undefined && { diff }),
          files,
          turnCount: checkpoints.length,
        })
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        console.error('[diffs] get full diff failed:', msg)
        return jsonResponse({ error: 'Internal server error' }, { status: 500 })
      }
    })
  }),
)

// ─── Route: GET /api/agents/:agentId/diffs/vs-main ──────────────────────────
// Workspace vs the project's configured default branch (PAN-4501).

const getVsMainDiffRoute = HttpRouter.add(
  'GET',
  '/api/agents/:agentId/diffs/vs-main',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const originCheck = validateOrigin(request)
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 })
    }

    const params = yield* HttpRouter.params
    const agentId = params.agentId
    const readModel = yield* ReadModelService

    return yield* Effect.promise(async () => {
      try {
        const snapshot = await Effect.runPromise(readModel.getSnapshot)
        const agent = (snapshot.agents as any[]).find((a: any) => a.id === agentId)
        if (!agent) {
          return jsonResponse({ error: 'Agent not found' }, { status: 404 })
        }

        const workspace: string | null = agent.workspace ?? null
        if (!workspace) {
          return jsonResponse({ error: 'Agent has no workspace' }, { status: 400 })
        }

        const url = new URL(request.url, 'http://localhost')
        const filePath = url.searchParams.get('file') ?? undefined
        const diffOptions = diffOptionsFromSearchParams(url.searchParams)
        const result = await diffVsDefaultBranch(workspace, { ...(filePath !== undefined && { filePath }), ...diffOptions })

        return jsonResponse({ agentId, ...result })
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        console.error('[diffs] get vs-main diff failed:', msg)
        return jsonResponse({ error: 'Internal server error' }, { status: 500 })
      }
    })
  }),
)

// ─── Route: POST /api/agents/:agentId/diffs/test-checkpoint ─────────────────
// Test-only: captures a checkpoint and emits a turn_diff_completed event.

const postTestCheckpointRoute = HttpRouter.add(
  'POST',
  '/api/agents/:agentId/diffs/test-checkpoint',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const originCheck = validateOrigin(request)
    if (!originCheck.ok) {
      return jsonResponse({ error: originCheck.error }, { status: 403 })
    }

    const params = yield* HttpRouter.params
    const agentId = params.agentId
    if (!agentId) {
      return jsonResponse({ error: 'agentId required' }, { status: 400 })
    }
    const readModel = yield* ReadModelService

    return yield* Effect.promise(async () => {
      try {
        const snapshot = await Effect.runPromise(readModel.getSnapshot)
        const agent = (snapshot.agents as any[]).find((a: any) => a.id === agentId)
        if (!agent) {
          return jsonResponse({ error: 'Agent not found' }, { status: 404 })
        }

        const workspace: string | null = agent.workspace ?? null
        if (!workspace) {
          return jsonResponse({ error: 'Agent has no workspace' }, { status: 400 })
        }

        const turnId = `test-turn-${Date.now()}`

        // Capture checkpoint
        await Effect.runPromise(captureCheckpoint(workspace, agentId, turnId))

        // Get file changes from previous checkpoint (if any)
        const checkpoints = await Effect.runPromise(listCheckpoints(workspace, agentId))
        const prevCheckpoint = checkpoints.length >= 2 ? checkpoints[checkpoints.length - 2]! : null
        let files: Array<{ path: string; kind?: string; additions?: number; deletions?: number }> = []
        if (prevCheckpoint) {
          files = await Effect.runPromise(diffCheckpointFiles(workspace, agentId, prevCheckpoint, turnId))
        }

        // Emit event
        const store = getEventStore()
        await store.appendAsync({
          type: 'agent.turn_diff_completed',
          timestamp: new Date().toISOString(),
          payload: {
            agentId,
            turnId,
            completedAt: new Date().toISOString(),
            ...capTurnDiffFiles(files),
            checkpointRef: `refs/pan/turn/${agentId}/${turnId}`,
            assistantMessageId: undefined,
            checkpointTurnCount: checkpoints.length,
          },
        } as any)

        return jsonResponse({ turnId, files, checkpointCount: checkpoints.length })
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        console.error('[diffs] test checkpoint failed:', msg)
        return jsonResponse({ error: msg }, { status: 500 })
      }
    })
  }),
)

// ─── Compose ──────────────────────────────────────────────────────────────────

export const diffsRouteLayer = Layer.mergeAll(
  getDiffsRoute,
  getTurnDiffRoute,
  getFullDiffRoute,
  getVsMainDiffRoute,
  postTestCheckpointRoute,
)

export default diffsRouteLayer
