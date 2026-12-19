/** PAN-6669 WI-16: live mode of the timelapse pane with a fake transport. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => {
  const state = {
    listener: null as ((value: unknown) => void) | null,
    connect: null as ((client: unknown) => unknown) | null,
    unsubscribe: vi.fn(),
  }
  return {
    state,
    subscribe: vi.fn((connect: (client: unknown) => unknown, listener: (value: unknown) => void) => {
      state.connect = connect
      state.listener = listener
      return state.unsubscribe
    }),
  }
})

vi.mock('../../../lib/wsTransport', () => ({ getTransport: () => ({ subscribe: transport.subscribe }) }))

import { useTimelapseLive } from '../useTimelapseLive'
import type { TimelapseTarget } from '../useTimelapseData'

const WORKSPACE: TimelapseTarget = { kind: 'workspace', workspaceId: 'ws-1' }

function setup(target: TimelapseTarget, headSha: string | null = 'h1') {
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const controller = { appendEvents: vi.fn() }
  const remember = vi.fn()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const hook = renderHook(
    () => useTimelapseLive({ target, headSha, getController: () => controller as never, remember }),
    { wrapper },
  )
  return { hook, controller, remember, invalidate }
}

beforeEach(() => {
  transport.subscribe.mockClear()
  transport.state.unsubscribe.mockClear()
  transport.state.listener = null
})
afterEach(() => cleanup())

describe('useTimelapseLive', () => {
  it('appends the events and attributes of an append batch to the player', () => {
    const { hook, controller, remember } = setup(WORKSPACE)
    expect(hook.result.current).toBe(true)
    const events = [{ t: 5, path: 'new.ts', action: 'A', commit: 'c2' }]
    const attributes = { c2: { agent: 'agent-pan-1' } }
    transport.state.listener?.({ kind: 'append', headSha: 'h2', events, attributes })
    expect(controller.appendEvents).toHaveBeenCalledWith(events, attributes)
    expect(remember).toHaveBeenCalledWith({ events, attributes })
  })

  it('resubscribes after a reconnect from the last applied head', () => {
    setup(WORKSPACE)
    const subscribeLive = vi.fn(() => 'stream')
    const client = { 'pan.subscribeTimelapseLive': subscribeLive }
    transport.state.connect?.(client)
    expect(subscribeLive).toHaveBeenLastCalledWith({ workspaceId: 'ws-1', fromSha: 'h1' })
    transport.state.listener?.({ kind: 'append', headSha: 'h2', events: [], attributes: {} })
    transport.state.connect?.(client)
    expect(subscribeLive).toHaveBeenLastCalledWith({ workspaceId: 'ws-1', fromSha: 'h2' })
  })

  it('invalidates the timelapse query on a reset batch', () => {
    const { invalidate, controller } = setup(WORKSPACE)
    transport.state.listener?.({ kind: 'reset', headSha: 'h9' })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['timelapse', WORKSPACE] })
    expect(controller.appendEvents).not.toHaveBeenCalled()
  })

  it('never subscribes for a project target or without ready data', () => {
    expect(setup({ kind: 'project', projectKey: 'alpha' }).hook.result.current).toBe(false)
    expect(setup(WORKSPACE, null).hook.result.current).toBe(false)
    expect(transport.subscribe).not.toHaveBeenCalled()
  })

  it('unsubscribes on unmount', () => {
    const { hook } = setup(WORKSPACE)
    hook.unmount()
    expect(transport.state.unsubscribe).toHaveBeenCalledTimes(1)
  })
})
