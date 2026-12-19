/**
 * PAN-6708 WI-3: the data-in TimelapsePlayer with a fake player (happy-dom
 * has no WebGL2) — one mount per data, fork seek, color by without a remount,
 * theme remounts deferred by holdRemount, onController ordering and destroy.
 */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TimelapsePlayer } from '../TimelapsePlayer'

const player = vi.hoisted(() => {
  const make = (id: number) => ({
    id,
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setSpeed: vi.fn(),
    focus: vi.fn(),
    setColorBy: vi.fn(),
    appendEvents: vi.fn(),
    destroy: vi.fn(),
    getStats: vi.fn(() => ({ frames: 0, elapsedMs: 0, p95FrameMs: 0, playing: true, t: 42, endT: 100, startT: 0, speed: 2 })),
    getPlayback: vi.fn(() => ({ playing: true, t: 42, endT: 100, startT: 0, speed: 2 })),
    getLegend: vi.fn(() => []),
    startCapture: vi.fn(),
  })
  const controllers: ReturnType<typeof make>[] = []
  const mount = vi.fn((..._args: unknown[]) => {
    const controller = make(controllers.length + 1)
    controllers.push(controller)
    return controller
  })
  return { controllers, mount }
})

vi.mock('@overdeck/timelapse', () => ({ mount: player.mount }))

const DATA = { format: 'overdeck-timelapse-packed', schemaVersion: 1, paths: ['a.ts'], authors: ['Ann'], commits: [[100, 0, 'c1', [0]]] }

async function flushObserver(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

async function switchTheme(name: string): Promise<void> {
  document.documentElement.className = name
  await flushObserver()
}

beforeEach(() => {
  player.mount.mockClear()
  player.controllers.length = 0
})

afterEach(() => {
  cleanup()
  document.documentElement.className = ''
})

describe('TimelapsePlayer', () => {
  it('mounts once with the data and plays from the start', () => {
    render(<TimelapsePlayer data={DATA} colorBy="extension" />)
    expect(player.mount).toHaveBeenCalledTimes(1)
    expect(player.mount.mock.calls[0][1]).toBe(DATA)
    expect(player.controllers[0].play).toHaveBeenCalled()
    expect(player.controllers[0].seek).not.toHaveBeenCalled()
  })

  it('seeks to forkT and plays', () => {
    render(<TimelapsePlayer data={DATA} forkT={50} colorBy="extension" />)
    const [controller] = player.controllers
    expect(controller.seek).toHaveBeenCalledWith(50)
    expect(controller.seek.mock.invocationCallOrder[0]).toBeLessThan(controller.play.mock.invocationCallOrder[0])
  })

  it('changes color by without remounting', () => {
    const view = render(<TimelapsePlayer data={DATA} colorBy="extension" />)
    view.rerender(<TimelapsePlayer data={DATA} colorBy="model" />)
    expect(player.controllers[0].setColorBy).toHaveBeenCalledWith('model')
    expect(player.mount).toHaveBeenCalledTimes(1)
  })

  it('remounts on a theme change, reporting null before the new controller and keeping the time', async () => {
    const reports: (number | null)[] = []
    render(<TimelapsePlayer data={DATA} colorBy="extension" onController={(c) => reports.push(c ? (c as unknown as { id: number }).id : null)} />)
    await switchTheme('light')
    expect(player.mount).toHaveBeenCalledTimes(2)
    expect(player.controllers[0].destroy).toHaveBeenCalledTimes(1)
    expect(reports).toEqual([1, null, 2])
    expect(player.controllers[1].seek).toHaveBeenCalledWith(42)
    expect(player.controllers[1].setSpeed).toHaveBeenCalledWith(2)
    expect(player.controllers[1].play).toHaveBeenCalled()
  })

  it('defers a theme remount while holdRemount is true', async () => {
    const reports: (number | null)[] = []
    const onController = (c: unknown) => reports.push(c ? (c as { id: number }).id : null)
    const view = render(<TimelapsePlayer data={DATA} colorBy="extension" holdRemount onController={onController} />)
    await switchTheme('light')
    expect(player.mount).toHaveBeenCalledTimes(1)
    view.rerender(<TimelapsePlayer data={DATA} colorBy="extension" holdRemount={false} onController={onController} />)
    expect(player.mount).toHaveBeenCalledTimes(2)
    expect(reports).toEqual([1, null, 2])
  })

  it('remounts for new data at its fork point', () => {
    const view = render(<TimelapsePlayer data={DATA} colorBy="extension" />)
    const next = { ...DATA }
    view.rerender(<TimelapsePlayer data={next} forkT={70} colorBy="extension" />)
    expect(player.mount).toHaveBeenCalledTimes(2)
    expect(player.controllers[1].seek).toHaveBeenCalledWith(70)
  })

  it('destroys the player on unmount after reporting null', () => {
    const reports: (number | null)[] = []
    const view = render(<TimelapsePlayer data={DATA} colorBy="extension" onController={(c) => reports.push(c ? 1 : null)} />)
    view.unmount()
    expect(player.controllers[0].destroy).toHaveBeenCalledTimes(1)
    expect(reports).toEqual([1, null])
  })
})
