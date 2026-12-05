import { describe, it, expect, vi, afterEach } from 'vitest'
import { Effect } from 'effect'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// PAN-6054: plan_usage.changed lands on the served read-model snapshot.

afterEach(() => {
  vi.restoreAllMocks()
})

const planUsage = {
  generatedAt: '2026-12-05T03:00:00.000Z',
  refreshMinutes: 5,
  claudePolling: true,
  providers: [],
}

describe('ReadModel plan usage (PAN-6054)', () => {
  it('serves the plan-usage snapshot after a plan_usage.changed event', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'pan-6054-read-model-'))
    const originalHome = process.env['OVERDECK_HOME']
    process.env['OVERDECK_HOME'] = tmpHome
    try {
      vi.resetModules()
      const { ReadModelService, ReadModelServiceLive } = await import('../read-model.js')
      const { AgentsResolver: AR } = await import('../../../lib/overdeck/agents.js')
      const { Layer: L } = await import('effect')
      const mockLayer = L.succeed(AR, AR.of({
        list: (_f: never) => Effect.succeed([] as never),
        get: (_id: never) => Effect.fail(new Error('not found') as never),
        isAlive: (_id: never) => Effect.succeed(false),
        getRuntime: (_id: never) => Effect.succeed(null),
        getHealthHistory: (_id: never) => Effect.succeed([]),
      }))
      const program = Effect.gen(function* () {
        const svc = yield* ReadModelService
        const before = yield* svc.getSnapshot
        svc.applyEvent({ type: 'plan_usage.changed', sequence: 1, timestamp: 't', payload: planUsage } as never)
        const after = yield* svc.getSnapshot
        return { before, after }
      })
      const { before, after } = await Effect.runPromise(Effect.provide(program, ReadModelServiceLive.pipe(L.provide(mockLayer))))
      expect(before.planUsage).toBeUndefined()
      expect(after.planUsage).toEqual(planUsage)
    } finally {
      process.env['OVERDECK_HOME'] = originalHome
      rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
