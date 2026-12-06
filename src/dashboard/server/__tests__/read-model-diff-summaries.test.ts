import { describe, it, expect, vi, afterEach } from 'vitest'
import { Effect, Layer } from 'effect'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSnapshot, TurnDiffSummary } from '@overdeck/contracts'
import { activityEntriesFromStoredEvents, shouldSkipCheckpointReconciliation } from '../read-model.js'
import { reconcileCheckpointSummaries } from '../checkpoint-reconciliation.js'
import type { CheckpointSummary } from '../../../lib/checkpoint/checkpoint-manager.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.doUnmock('../../../lib/agents.js')
  vi.doUnmock('../../../lib/agent-enrichment.js')
})

async function withIsolatedReadModel<T>(
  run: (svc: {
    getSnapshot: unknown
    getTurnDiffSummaries: (agentId: string) => unknown
    applyEvent: (event: unknown) => void
  }) => Promise<T>,
  options?: { setupMocks?: () => void; initialOverdeckAgents?: ReadonlyArray<unknown> },
): Promise<T> {
  const tmpHome = mkdtempSync(join(tmpdir(), 'pan-1024-read-model-'))
  const originalHome = process.env['OVERDECK_HOME']
  process.env['OVERDECK_HOME'] = tmpHome

  try {
    vi.resetModules()
    options?.setupMocks?.()
    const { ReadModelService, ReadModelServiceLive } = await import('../read-model.js')
    const { AgentsResolver: AR } = await import('../../../lib/overdeck/agents.js')
    const { Layer: L } = await import('effect')
    const agents = options?.initialOverdeckAgents ?? []
    const mockLayer = L.succeed(AR, AR.of({
      list: (_f: never) => Effect.succeed(agents as never),
      get: (_id: never) => Effect.fail(new Error('not found') as never),
      isAlive: (_id: never) => Effect.succeed(false),
      getRuntime: (_id: never) => Effect.succeed(null),
      getHealthHistory: (_id: never) => Effect.succeed([]),
    }))
    const program = Effect.gen(function* () {
      const svc = yield* ReadModelService
      return yield* Effect.promise(() => run(svc as never))
    })
    return await Effect.runPromise(Effect.provide(program, ReadModelServiceLive.pipe(L.provide(mockLayer))))
  } finally {
    process.env['OVERDECK_HOME'] = originalHome
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

describe('ReadModel diff summaries', () => {
  it('converts stored activity rows and keeps only the newest state per activity id', () => {
    const entries = activityEntriesFromStoredEvents([
      {
        timestamp: '2026-06-11T23:19:00.000Z',
        payload: { id: 'restart-1', source: 'dashboard', message: 'Older state transition' },
      },
      {
        timestamp: '2026-06-11T23:20:00.000Z',
        payload: { id: 'older-1', timestamp: '2026-06-11T23:20:01.000Z', message: 'Payload timestamp wins' },
      },
      {
        timestamp: '2026-06-11T23:24:05.000Z',
        payload: { id: 'restart-1', source: 'dashboard', message: 'Dashboard restarted via pan reload' },
      },
    ]) as Array<Record<string, unknown>>

    expect(entries).toEqual([
      {
        id: 'restart-1',
        timestamp: '2026-06-11T23:24:05.000Z',
        source: 'dashboard',
        message: 'Dashboard restarted via pan reload',
      },
      {
        id: 'older-1',
        timestamp: '2026-06-11T23:20:01.000Z',
        message: 'Payload timestamp wins',
      },
    ])
  })

  it('keeps turn diff summaries off the dashboard snapshot while serving them separately', async () => {
    const timestamp = '2026-05-08T05:00:00.000Z'

    const result = await withIsolatedReadModel(async (readModel) => {
      readModel.applyEvent({
        type: 'agent.started',
        sequence: 1,
        timestamp,
        payload: {
          agentId: 'agent-1024',
          agent: {
            id: 'agent-1024',
            issueId: 'PAN-1024',
            workspace: '/tmp/pan-1024',
            status: 'running',
          },
        },
      })

      readModel.applyEvent({
        type: 'agent.turn_diff_completed',
        sequence: 2,
        timestamp,
        payload: {
          agentId: 'agent-1024',
          turnId: 'turn-1',
          completedAt: timestamp,
          files: [{ path: 'src/example.ts', additions: 3, deletions: 1 }],
          checkpointRef: 'refs/pan/turn/turn-1',
        },
      })

      const snapshot = await Effect.runPromise(readModel.getSnapshot as Effect.Effect<any>)
      const summaries = await Effect.runPromise(readModel.getTurnDiffSummaries('agent-1024') as Effect.Effect<any>)
      return { snapshot, summaries }
    })

    expect(result.snapshot).not.toHaveProperty('turnDiffSummariesByAgentId')
    expect(result.summaries).toEqual([
      {
        turnId: 'turn-1',
        completedAt: timestamp,
        files: [{ path: 'src/example.ts', additions: 3, deletions: 1 }],
        checkpointRef: 'refs/pan/turn/turn-1',
      },
    ])
  }, 30000)

  it('keeps a 100+ agent serialized dashboard snapshot under 5 MB even when retained diff summaries exceed that size in memory', async () => {
    const encoder = new TextEncoder()
    const baseTimestamp = Date.parse('2026-05-08T05:00:00.000Z')
    const agentCount = 101
    const turnsPerAgent = 205
    const filesPerTurn = 3

    const result = await withIsolatedReadModel(async (readModel) => {
      let sequence = 0
      const agentIds: string[] = []

      for (let agentIndex = 0; agentIndex < agentCount; agentIndex++) {
        const agentId = `agent-${agentIndex + 1}`
        agentIds.push(agentId)

        sequence += 1
        const startedAt = new Date(baseTimestamp + sequence * 1000).toISOString()
        readModel.applyEvent({
          type: 'agent.started',
          sequence,
          timestamp: startedAt,
          payload: {
            agentId,
            agent: {
              id: agentId,
              issueId: `PAN-${2000 + agentIndex}`,
              workspace: `/tmp/pan-${agentIndex + 1}`,
              status: 'running',
            },
          },
        })

        for (let turn = 1; turn <= turnsPerAgent; turn++) {
          sequence += 1
          const timestamp = new Date(baseTimestamp + sequence * 1000).toISOString()
          readModel.applyEvent({
            type: 'agent.turn_diff_completed',
            sequence,
            timestamp,
            payload: {
              agentId,
              turnId: `turn-${turn}`,
              completedAt: timestamp,
              checkpointRef: `refs/pan/turn/${agentId}/turn-${turn}`,
              files: Array.from({ length: filesPerTurn }, (_, fileIndex) => ({
                path: `src/features/${agentId}/turn-${turn}/deeply/nested/component-${fileIndex + 1}-${'x'.repeat(64)}.ts`,
                additions: fileIndex + 1,
                deletions: fileIndex % 2,
              })),
            },
          })
        }
      }

      let retainedSummaryBytes = 0
      for (const agentId of agentIds) {
        const summaries = await Effect.runPromise(readModel.getTurnDiffSummaries(agentId) as Effect.Effect<any>)
        retainedSummaryBytes += encoder.encode(JSON.stringify(summaries)).length
      }

      const snapshot = await Effect.runPromise(readModel.getSnapshot as Effect.Effect<any>)
      const serializedSnapshotBytes = encoder.encode(JSON.stringify(snapshot)).length
      return { snapshot, retainedSummaryBytes, serializedSnapshotBytes }
    })

    expect(result.snapshot).not.toHaveProperty('turnDiffSummariesByAgentId')
    expect(result.retainedSummaryBytes).toBeGreaterThan(5 * 1024 * 1024)
    expect(result.serializedSnapshotBytes).toBeLessThan(5 * 1024 * 1024)
  }, 30000)

  it('returns defensive copies of in-memory turn diff summaries', async () => {
    const timestamp = '2026-05-08T05:00:00.000Z'

    const result = await withIsolatedReadModel(async (readModel) => {
      readModel.applyEvent({
        type: 'agent.started',
        sequence: 1,
        timestamp,
        payload: {
          agentId: 'agent-1024',
          agent: {
            id: 'agent-1024',
            issueId: 'PAN-1024',
            workspace: '/tmp/pan-1024',
            status: 'running',
          },
        },
      })

      readModel.applyEvent({
        type: 'agent.turn_diff_completed',
        sequence: 2,
        timestamp,
        payload: {
          agentId: 'agent-1024',
          turnId: 'turn-1',
          completedAt: timestamp,
          files: [{ path: 'src/example.ts', additions: 3, deletions: 1 }],
        },
      })

      const first = await Effect.runPromise(readModel.getTurnDiffSummaries('agent-1024') as Effect.Effect<any>)
      first[0].files[0].path = 'mutated.ts'
      const second = await Effect.runPromise(readModel.getTurnDiffSummaries('agent-1024') as Effect.Effect<any>)
      return second
    })

    expect(result[0].files[0].path).toBe('src/example.ts')
  }, 30000)

  it('retains only the latest 200 in-memory turn diff summaries per agent', async () => {
    const baseTimestamp = Date.parse('2026-05-08T05:00:00.000Z')

    const result = await withIsolatedReadModel(async (readModel) => {
      readModel.applyEvent({
        type: 'agent.started',
        sequence: 1,
        timestamp: new Date(baseTimestamp).toISOString(),
        payload: {
          agentId: 'agent-1024',
          agent: {
            id: 'agent-1024',
            issueId: 'PAN-1024',
            workspace: '/tmp/pan-1024',
            status: 'running',
          },
        },
      })

      for (let turn = 1; turn <= 205; turn++) {
        const timestamp = new Date(baseTimestamp + turn * 1000).toISOString()
        readModel.applyEvent({
          type: 'agent.turn_diff_completed',
          sequence: turn + 1,
          timestamp,
          payload: {
            agentId: 'agent-1024',
            turnId: `turn-${turn}`,
            completedAt: timestamp,
            files: [{ path: `src/example-${turn}.ts`, additions: turn, deletions: 0 }],
          },
        })
      }

      return Effect.runPromise(readModel.getTurnDiffSummaries('agent-1024') as Effect.Effect<any>)
    })

    expect(result).toHaveLength(200)
    expect(result[0].turnId).toBe('turn-6')
    expect(result.at(-1)?.turnId).toBe('turn-205')
  }, 30000)
})

// PAN-6151: boot reconciliation lives in checkpoint-reconciliation.ts and
// reads each agent's retained summaries in one batched call.
describe('reconcileCheckpointSummaries', () => {
  const agent = (id: string, overrides: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
    id, issueId: 'PAN-1024', status: 'running', workspace: `/tmp/${id}`, ...overrides,
  }) as AgentSnapshot
  const summary = (turn: number): CheckpointSummary => ({
    turnId: `turn-${turn}`,
    completedAt: new Date(Date.parse('2026-05-08T05:00:00.000Z') + turn * 1000).toISOString(),
    files: [{ path: `turn-${turn}.ts`, additions: 1, deletions: 0 }],
    checkpointTurnCount: turn,
  })
  const noLegacyRefs = async () => 0
  const exists = async () => true

  it('caps reconciliation at the retained window with absolute turn counts and checkpoint refs (ac1)', async () => {
    const readSummaries = vi.fn(async () => Array.from({ length: 200 }, (_, index) => summary(index + 6)))
    const onSummaries = vi.fn()

    const reconciled = await reconcileCheckpointSummaries([agent('agent-reconcile')], () => false, onSummaries, {
      readSummaries, deleteLegacyRefs: noLegacyRefs, workspaceExists: exists,
    })

    expect(reconciled).toBe(1)
    expect(readSummaries).toHaveBeenCalledTimes(1)
    expect(readSummaries).toHaveBeenCalledWith('/tmp/agent-reconcile', 'agent-reconcile', 200)
    expect(onSummaries).toHaveBeenCalledTimes(1)
    const [agentId, summaries] = onSummaries.mock.calls[0] as [string, TurnDiffSummary[]]
    expect(agentId).toBe('agent-reconcile')
    expect(summaries).toHaveLength(200)
    expect(summaries[0]?.turnId).toBe('turn-6')
    expect(summaries[0]?.checkpointTurnCount).toBe(6)
    expect(summaries.at(-1)?.turnId).toBe('turn-205')
    expect(summaries.at(-1)?.checkpointTurnCount).toBe(205)
    for (const entry of summaries) {
      expect(entry.checkpointRef).toBe(`refs/pan/turn/agent-reconcile/${entry.turnId}`)
    }
  })

  it('skips a missing workspace, an agent with summaries and a stopped agent (ac2)', async () => {
    const readSummaries = vi.fn(async () => [summary(1)])
    const onSummaries = vi.fn()

    const reconciled = await reconcileCheckpointSummaries(
      [agent('agent-gone'), agent('agent-has'), agent('agent-stopped', { status: 'stopped' }), agent('agent-live')],
      (agentId) => agentId === 'agent-has',
      onSummaries,
      {
        readSummaries,
        deleteLegacyRefs: noLegacyRefs,
        workspaceExists: async (path) => path !== '/tmp/agent-gone',
      },
    )

    expect(reconciled).toBe(1)
    expect(readSummaries.mock.calls.map(([, agentId]) => agentId)).toEqual(['agent-live'])
    expect(onSummaries.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-live'])
  })

  it('keeps going after one agent\'s read throws (ac3)', async () => {
    const readSummaries = vi.fn(async (_cwd: string, agentId: string) => {
      if (agentId === 'agent-broken') throw new Error('not a git repository')
      return [summary(1)]
    })
    const onSummaries = vi.fn()

    const reconciled = await reconcileCheckpointSummaries(
      [agent('agent-broken'), agent('agent-ok')], () => false, onSummaries,
      { readSummaries, deleteLegacyRefs: noLegacyRefs, workspaceExists: exists },
    )

    expect(reconciled).toBe(1)
    expect(onSummaries.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-ok'])
  })
})

describe('shouldSkipCheckpointReconciliation', () => {
  it('skips agents without a workspace or with terminal statuses', () => {
    expect(shouldSkipCheckpointReconciliation({ status: 'running', workspace: undefined })).toBe(true)
    expect(shouldSkipCheckpointReconciliation({ status: 'stopped', workspace: '/tmp/pan-1024' })).toBe(true)
    expect(shouldSkipCheckpointReconciliation({ status: 'running', workspace: '/tmp/pan-1024' })).toBe(false)
  })
})
