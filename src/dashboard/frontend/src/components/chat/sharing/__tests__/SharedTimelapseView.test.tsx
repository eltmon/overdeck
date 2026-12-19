/**
 * PAN-6708 WI-17: the shared timelapse screen with a fake player (happy-dom has no WebGL2) — each
 * state's text, one mount with the payload's data, Color by without a remount, and no export,
 * share or file actions.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SharedTimelapseView } from '../SharedTimelapseView'

const player = vi.hoisted(() => {
  const controller = {
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setSpeed: vi.fn(),
    focus: vi.fn(),
    setColorBy: vi.fn(),
    appendEvents: vi.fn(),
    destroy: vi.fn(),
    getStats: vi.fn(() => ({ frames: 0, elapsedMs: 0, p95FrameMs: 0, playing: false, t: 0, endT: 0, startT: 0, speed: 1 })),
    getPlayback: vi.fn(() => ({ playing: false, t: 0, endT: 0, startT: 0, speed: 1 })),
    getLegend: vi.fn(() => []),
    startCapture: vi.fn(),
  }
  return { controller, mount: vi.fn((..._args: unknown[]) => controller) }
})

vi.mock('@overdeck/timelapse', () => ({ mount: player.mount }))

const DATA = { format: 'overdeck-timelapse-packed', schemaVersion: 1, paths: ['a.ts'], authors: ['Ann'], commits: [[100, 0, 'c1', [0]]] }
const READY = { status: 'ready' as const, title: 'Timelapse · Alpha', headSha: 'abcdef1', forkT: 50, data: DATA }

beforeEach(() => {
  player.mount.mockClear()
  for (const fn of Object.values(player.controller)) fn.mockClear()
})

afterEach(() => {
  cleanup()
})

describe('SharedTimelapseView', () => {
  it('says the host is connecting, building or cannot share', () => {
    const view = render(<SharedTimelapseView timelapse={{ status: 'waiting' }} />)
    expect(screen.getByText('Connecting to the host…')).toBeTruthy()
    view.rerender(<SharedTimelapseView timelapse={{ status: 'building', phase: 'git' }} />)
    expect(screen.getByText(/The host is building the timelapse…/)).toBeTruthy()
    expect(screen.getByText('git')).toBeTruthy()
    for (const [reason, text] of [
      ['target_not_found', 'This timelapse is no longer available on the host.'],
      ['not_a_git_repo', "The host's timelapse needs a git repository."],
      ['build_failed', 'The host could not build this timelapse.'],
      ['too_large', 'This timelapse is too large to share.'],
    ] as const) {
      view.rerender(<SharedTimelapseView timelapse={{ status: 'unavailable', reason }} />)
      expect(screen.getByText(text)).toBeTruthy()
    }
    expect(player.mount).not.toHaveBeenCalled()
  })

  it('mounts the player once with the data, at the fork point, and colors locally', async () => {
    render(<SharedTimelapseView timelapse={READY} />)
    await screen.findByTestId('timelapse-host')
    expect(player.mount).toHaveBeenCalledTimes(1)
    expect(player.mount.mock.calls[0][1]).toBe(DATA)
    expect(player.controller.seek).toHaveBeenCalledWith(50)
    expect(screen.getByText('Timelapse · Alpha')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Color by'), { target: { value: 'model' } })
    expect(player.controller.setColorBy).toHaveBeenCalledWith('model')
    expect(player.mount).toHaveBeenCalledTimes(1)
  })

  it('seeks on a track click and offers no export, share or file actions', async () => {
    render(<SharedTimelapseView timelapse={READY} />)
    await screen.findByTestId('timelapse-host')
    const options = player.mount.mock.calls[0][2] as { onTrackClick(point: { t: number }): void }
    options.onTrackClick({ t: 77 })
    expect(player.controller.seek).toHaveBeenCalledWith(77)
    expect(screen.queryByRole('button', { name: /Export/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Share/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Open file/ })).toBeNull()
  })

  it('shows a notice instead of failing the page when the player rejects the data', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    player.mount.mockImplementationOnce(() => {
      throw new Error('invalid timelapse data')
    })
    render(<SharedTimelapseView timelapse={{ ...READY, data: {} }} />)
    expect(await screen.findByText('This timelapse could not be shown.')).toBeTruthy()
    error.mockRestore()
  })
})
