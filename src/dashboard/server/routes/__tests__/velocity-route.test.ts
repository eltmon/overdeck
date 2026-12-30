/**
 * GET /api/velocity keeps its transition rates when the parked read fails (PAN-7972).
 */
import { Effect, Fiber } from 'effect'
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { eventually } from '../../../../../tests/helpers/eventually.js'
import { EventStoreService } from '../../services/domain-services.js'

const mocks = vi.hoisted(() => ({
  resolveParkedPopulation: vi.fn(),
}))

vi.mock('../../../../lib/parked/resolver.js', () => ({
  resolveParkedPopulation: mocks.resolveParkedPopulation,
}))

import { velocityRouteLayer } from '../velocity.js'

const recently = () => new Date(Date.now() - 60_000).toISOString()

const eventsByType: Record<string, Array<{ type: string; payload: unknown }>> = {
  'issue.transitioned': [{ type: 'issue.transitioned', payload: { state: 'in_progress' } }],
  'review.approved': [{ type: 'review.approved', payload: {} }],
  'merge.ready': [{ type: 'merge.ready', payload: {} }],
}

const eventStore = {
  queryByType: (type: string) => Effect.sync(() =>
    (eventsByType[type] ?? []).map((event, index) => ({ ...event, sequence: index + 1, timestamp: recently() })),
  ),
}

function velocityEffect() {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/velocity'))
  return Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(velocityRouteLayer), (app) =>
      Effect.provideService(
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
        EventStoreService,
        eventStore as any,
      ),
    ),
  )
}

async function getVelocity(): Promise<{ status: number; body: any }> {
  const response = await Effect.runPromise(velocityEffect())
  const web = HttpServerResponse.toWeb(response)
  return { status: web.status, body: await web.json() }
}

const rates = {
  windowMinutes: 60,
  transitions: 3,
  transitionsPerHour: 3,
  byStage: { plan: 0, work: 1, review: 1, merge: 1 },
}

describe('GET /api/velocity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the transition rates and answers null when the parked read rejects', async () => {
    mocks.resolveParkedPopulation.mockRejectedValue(new Error('agent store unreadable'))

    const { status, body } = await getVelocity()

    expect(status).toBe(200)
    expect(body).toEqual({ ...rates, parkedTotal: null, parkedByOrbit: null })
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledWith('[velocity] parked population unavailable: agent store unreadable')
  })

  it('answers zero, not null, for an empty parked population', async () => {
    mocks.resolveParkedPopulation.mockResolvedValue([])

    const { body } = await getVelocity()

    expect(body).toEqual({ ...rates, parkedTotal: 0, parkedByOrbit: {} })
  })

  it('counts issues and orbits when the parked read succeeds', async () => {
    mocks.resolveParkedPopulation.mockResolvedValue([
      { issueId: 'PAN-1', orbit: 'review' },
      { issueId: 'PAN-1', orbit: 'merge' },
    ])

    const { body } = await getVelocity()

    expect(body).toEqual({ ...rates, parkedTotal: 1, parkedByOrbit: { review: 1, merge: 1 } })
  })

  it('an interrupted request is not reported as a parked failure', async () => {
    let rejectParked: (error: Error) => void = () => {}
    mocks.resolveParkedPopulation.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectParked = reject }),
    )

    const fiber = Effect.runFork(velocityEffect())
    await eventually(() => expect(mocks.resolveParkedPopulation).toHaveBeenCalledTimes(1))
    await Effect.runPromise(Fiber.interrupt(fiber))
    rejectParked(new Error('too late'))
    await new Promise((resolve) => setImmediate(resolve))

    expect(console.warn).not.toHaveBeenCalled()
  })
})
