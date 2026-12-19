/** PAN-6708 WI-4: the Video clip dialog — fields, Record, Discard, saving and errors. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClipExportDialog } from '../ClipExportDialog'
import type { ClipController, ClipRecording, ClipResult } from '../clipRecorder'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const DAY = 86_400
const JAN_5 = Date.UTC(2026, 0, 5) / 1000
const JAN_8 = Date.UTC(2026, 0, 8) / 1000
const END = Date.UTC(2026, 1, 1, 12) / 1000

function controller(): ClipController {
  return {
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setSpeed: vi.fn(),
    getPlayback: () => ({ t: JAN_5, endT: END, playing: true, speed: 1, startT: JAN_5 - 3 * DAY }),
    startCapture: vi.fn(),
  }
}

function deferred() {
  let resolve!: (value: ClipResult | null) => void
  let reject!: (error: unknown) => void
  const done = new Promise<ClipResult | null>((res, rej) => {
    resolve = res
    reject = rej
  })
  const recording: ClipRecording & { stop: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> } = {
    done,
    stop: vi.fn(),
    cancel: vi.fn(() => resolve(null)),
  }
  return { recording, resolve, reject }
}

function renderDialog(recordClip: ReturnType<typeof vi.fn>, saveBlob = vi.fn(), onClose = vi.fn()) {
  render(
    <ClipExportDialog
      controller={controller()}
      label="Timelapse · Overdeck"
      defaultFromT={JAN_5}
      onClose={onClose}
      deps={{ recordClip: recordClip as never, saveBlob }}
    />,
  )
  return { saveBlob, onClose }
}

function setDate(name: string, value: string): void {
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
}

afterEach(() => {
  cleanup()
  toast.success.mockClear()
  toast.error.mockClear()
  vi.useRealTimers()
})

describe('ClipExportDialog', () => {
  it('records the chosen UTC day range at the chosen speed', () => {
    const { recording } = deferred()
    const recordClip = vi.fn(() => recording)
    renderDialog(recordClip)
    setDate('From', '2026-01-05')
    setDate('To', '2026-01-08')
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    expect(recordClip).toHaveBeenCalledWith(expect.anything(), { fromT: JAN_5, toT: Math.min(END, JAN_8 + DAY - 1), speed: 4 })
    expect(screen.getByRole('status').textContent).toContain('Recording… 0 s')
  })

  it('caps To at the end of history', () => {
    const { recording } = deferred()
    const recordClip = vi.fn(() => recording)
    renderDialog(recordClip)
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    expect(recordClip.mock.calls[0][1]).toMatchObject({ fromT: JAN_5, toT: END, speed: 1 })
  })

  it('disables Record when From is after To', () => {
    renderDialog(vi.fn())
    setDate('From', '2026-01-09')
    setDate('To', '2026-01-08')
    expect((screen.getByRole('button', { name: 'Record' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('disables Record for a day outside the history, and allows its first and last days', () => {
    renderDialog(vi.fn())
    const record = () => (screen.getByRole('button', { name: 'Record' }) as HTMLButtonElement).disabled
    setDate('From', '2026-01-01')
    expect(record()).toBe(true)
    setDate('From', '2026-01-02')
    setDate('To', '2026-02-01')
    expect(record()).toBe(false)
    setDate('To', '2026-02-02')
    expect(record()).toBe(true)
  })

  it('Discard cancels and saves nothing', async () => {
    const { recording } = deferred()
    const { saveBlob, onClose } = renderDialog(vi.fn(() => recording))
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await act(async () => {
      await recording.done
    })
    expect(recording.cancel).toHaveBeenCalled()
    expect(saveBlob).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('saves an MP4 result under the clip file name', async () => {
    const { recording, resolve } = deferred()
    const { saveBlob, onClose } = renderDialog(vi.fn(() => recording))
    setDate('To', '2026-02-01')
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop and save' }))
    expect(recording.stop).toHaveBeenCalled()
    const blob = new Blob(['x'], { type: 'video/mp4' })
    await act(async () => {
      resolve({ blob, mimeType: 'video/mp4;codecs=avc1.640033', truncated: false })
      await recording.done
    })
    expect(saveBlob).toHaveBeenCalledWith(blob, 'timelapse-overdeck-timelapse-2026-01-05-to-2026-02-01.mp4')
    expect(toast.success).toHaveBeenCalledWith('Saved timelapse-overdeck-timelapse-2026-01-05-to-2026-02-01.mp4')
    expect(onClose).toHaveBeenCalled()
  })

  it('names a truncated clip in the toast', async () => {
    const { recording, resolve } = deferred()
    renderDialog(vi.fn(() => recording))
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    await act(async () => {
      resolve({ blob: new Blob(['x']), mimeType: 'video/webm', truncated: true })
      await recording.done
    })
    expect(toast.success.mock.calls[0][0]).toMatch(/^Saved the first 5 minutes as timelapse-overdeck-timelapse-.*\.webm$/)
  })

  it('toasts a recording error and closes', async () => {
    const { recording, reject } = deferred()
    const { onClose } = renderDialog(vi.fn(() => recording))
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    await act(async () => {
      reject(new Error('encoder died'))
      await recording.done.catch(() => undefined)
    })
    expect(toast.error).toHaveBeenCalledWith('encoder died')
    expect(onClose).toHaveBeenCalled()
  })

  it('counts the elapsed seconds', async () => {
    vi.useFakeTimers()
    const { recording } = deferred()
    renderDialog(vi.fn(() => recording))
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(screen.getByRole('status').textContent).toContain('Recording… 3 s')
  })
})
