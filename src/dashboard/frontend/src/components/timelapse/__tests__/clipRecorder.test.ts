/** PAN-6708 WI-2: the timelapse clip recording driver. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CLIP_MAX_WALL_MS,
  clipBitsPerSecond,
  clipFileName,
  pickClipMimeType,
  recordClip,
  saveBlob,
  type ClipController,
  type ClipDeps,
} from '../clipRecorder'

const DAY = 86_400
const JAN_5 = Date.UTC(2026, 0, 5) / 1000
const FEB_1 = Date.UTC(2026, 1, 1) / 1000

class FakeRecorder extends EventTarget {
  static supported = (type: string) => type.startsWith('video/mp4')
  static isTypeSupported(type: string): boolean {
    return FakeRecorder.supported(type)
  }
  static instances: FakeRecorder[] = []
  state: 'inactive' | 'recording' = 'inactive'
  started: number[] = []
  stopCalls = 0
  constructor(
    readonly stream: unknown,
    readonly options: MediaRecorderOptions,
  ) {
    super()
    FakeRecorder.instances.push(this)
  }
  start(timeslice: number): void {
    this.state = 'recording'
    this.started.push(timeslice)
  }
  stop(): void {
    this.stopCalls += 1
    this.state = 'inactive'
    const data = Object.assign(new Event('dataavailable'), { data: new Blob(['clip-bytes']) })
    this.dispatchEvent(data)
    this.dispatchEvent(new Event('stop'))
  }
}

interface FakeController extends ClipController {
  calls: string[]
  stats: { t: number; startT: number; endT: number; playing: boolean; speed: number }
  captureStops: number
}

function fakeController(): FakeController {
  const controller: FakeController = {
    calls: [],
    stats: { t: JAN_5 + 3 * DAY, startT: JAN_5 - DAY, endT: FEB_1 + DAY, playing: true, speed: 2 },
    captureStops: 0,
    play() {
      controller.calls.push('play')
      controller.stats.playing = true
    },
    pause() {
      controller.calls.push('pause')
      controller.stats.playing = false
    },
    seek(t) {
      controller.calls.push(`seek(${t})`)
      controller.stats.t = t
    },
    setSpeed(x) {
      controller.calls.push(`setSpeed(${x})`)
      controller.stats.speed = x
    },
    getPlayback() {
      return { ...controller.stats }
    },
    startCapture() {
      controller.calls.push('startCapture')
      return {
        stream: {} as MediaStream,
        width: 640,
        height: 360,
        stop: () => {
          controller.captureStops += 1
        },
      }
    },
  }
  return controller
}

function frameQueue() {
  let queue: FrameRequestCallback[] = []
  let clock = 0
  const deps: Partial<ClipDeps> = {
    MediaRecorder: FakeRecorder as unknown as typeof MediaRecorder,
    requestAnimationFrame: (cb) => {
      queue.push(cb)
      return queue.length
    },
    cancelAnimationFrame: () => {
      queue = []
    },
    now: () => clock,
  }
  return {
    deps,
    setNow(ms: number) {
      clock = ms
    },
    run() {
      const callbacks = queue
      queue = []
      for (const cb of callbacks) cb(clock)
    },
  }
}

beforeEach(() => {
  FakeRecorder.instances = []
  FakeRecorder.supported = (type) => type.startsWith('video/mp4')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pickClipMimeType', () => {
  it('prefers MP4, falls back to WebM, and is null without MediaRecorder', () => {
    expect(pickClipMimeType((type) => type.startsWith('video/mp4'))).toBe('video/mp4;codecs=avc1.640033')
    expect(pickClipMimeType((type) => type.startsWith('video/webm'))).toBe('video/webm;codecs=vp9')
    expect(pickClipMimeType(() => false)).toBeNull()
    expect(pickClipMimeType(null)).toBeNull()
    vi.stubGlobal('MediaRecorder', undefined)
    expect(pickClipMimeType()).toBeNull()
  })
})

describe('clipFileName and clipBitsPerSecond', () => {
  it('names the clip from the label, the UTC dates and the type', () => {
    expect(clipFileName('Timelapse · Overdeck', JAN_5, FEB_1 + DAY - 1, 'video/mp4;codecs=avc1.640033')).toBe(
      'timelapse-overdeck-timelapse-2026-01-05-to-2026-02-01.mp4',
    )
    expect(clipFileName('Timelapse · Overdeck', JAN_5, FEB_1, 'video/webm')).toBe('timelapse-overdeck-timelapse-2026-01-05-to-2026-02-01.webm')
    expect(clipFileName(' · ', JAN_5, FEB_1, 'video/webm')).toBe('timelapse-timelapse-2026-01-05-to-2026-02-01.webm')
  })

  it('clamps the bit rate', () => {
    expect(clipBitsPerSecond(10, 10, 30)).toBe(2.5e6)
    expect(clipBitsPerSecond(1920, 1080, 30)).toBe(3_110_400)
    expect(clipBitsPerSecond(8000, 8000, 30)).toBe(16e6)
  })
})

describe('recordClip', () => {
  it('records until toT, then resolves an MP4 blob and restores the player', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 4 }, frames.deps)
    const recorder = FakeRecorder.instances[0]
    expect(recorder.started).toEqual([1000])
    expect(recorder.options.mimeType).toBe('video/mp4;codecs=avc1.640033')
    expect(controller.calls.slice(0, 5)).toEqual(['pause', `seek(${JAN_5})`, 'setSpeed(4)', 'startCapture', 'play'])
    frames.run()
    expect(recorder.stopCalls).toBe(0)
    controller.stats.t = FEB_1
    frames.run()
    const result = await recording.done
    expect(recorder.stopCalls).toBe(1)
    expect(result?.blob.type).toBe('video/mp4')
    expect(result?.truncated).toBe(false)
    expect(controller.captureStops).toBe(1)
    expect(controller.calls.slice(-3)).toEqual([`seek(${JAN_5 + 3 * DAY})`, 'setSpeed(2)', 'play'])
  })

  it('ends at the end of history', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1 + 10 * DAY, speed: 1 }, frames.deps)
    controller.stats.t = controller.stats.endT
    controller.stats.playing = false
    frames.run()
    expect((await recording.done)?.truncated).toBe(false)
  })

  it('stops after CLIP_MAX_WALL_MS with truncated true', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 0.5 }, frames.deps)
    frames.setNow(CLIP_MAX_WALL_MS)
    frames.run()
    expect((await recording.done)?.truncated).toBe(true)
  })

  it('stop() keeps the file early', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 1 }, frames.deps)
    recording.stop()
    expect((await recording.done)?.blob.size).toBeGreaterThan(0)
  })

  it('cancel() resolves null and restores the previous time, speed and play state', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 4 }, frames.deps)
    recording.cancel()
    expect(await recording.done).toBeNull()
    expect(controller.calls.slice(-3)).toEqual([`seek(${JAN_5 + 3 * DAY})`, 'setSpeed(2)', 'play'])
    expect(controller.captureStops).toBe(1)
  })

  it('does not resume playback when the player was paused', async () => {
    const controller = fakeController()
    controller.stats.playing = false
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 4 }, frames.deps)
    recording.cancel()
    await recording.done
    expect(controller.calls.at(-1)).toBe('setSpeed(2)')
  })

  it('rejects done on a recorder error', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 1 }, frames.deps)
    FakeRecorder.instances[0].dispatchEvent(Object.assign(new Event('error'), { error: new Error('encoder died') }))
    await expect(recording.done).rejects.toThrow('encoder died')
    expect(controller.captureStops).toBe(1)
  })

  it('rejects when no type can be recorded', async () => {
    FakeRecorder.supported = () => false
    const controller = fakeController()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 1 }, frameQueue().deps)
    await expect(recording.done).rejects.toThrow('This browser cannot record video')
    expect(controller.calls).toEqual([])
  })
})

describe('recordClip startup and limits (PAN-6708 review)', () => {
  it('stops the capture and restores playback when the recorder cannot be built', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    class BrokenRecorder extends FakeRecorder {
      constructor(stream: unknown, options: MediaRecorderOptions) {
        super(stream, options)
        throw new Error('no encoder')
      }
    }
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 4 }, { ...frames.deps, MediaRecorder: BrokenRecorder as unknown as typeof MediaRecorder })
    await expect(recording.done).rejects.toThrow('no encoder')
    expect(controller.captureStops).toBe(1)
    expect(controller.calls.slice(-3)).toEqual([`seek(${JAN_5 + 3 * DAY})`, 'setSpeed(2)', 'play'])
  })

  it('stops the capture and restores playback when the recorder cannot start', async () => {
    const controller = fakeController()
    const frames = frameQueue()
    class NoStartRecorder extends FakeRecorder {
      override start(): void {
        throw new Error('start refused')
      }
    }
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 4 }, { ...frames.deps, MediaRecorder: NoStartRecorder as unknown as typeof MediaRecorder })
    await expect(recording.done).rejects.toThrow('start refused')
    expect(controller.captureStops).toBe(1)
    expect(controller.calls.slice(-3)).toEqual([`seek(${JAN_5 + 3 * DAY})`, 'setSpeed(2)', 'play'])
  })

  it('refuses an empty range without touching playback', async () => {
    const controller = fakeController()
    const endT = controller.stats.endT
    const recording = recordClip(controller, { fromT: endT, toT: endT, speed: 1 }, frameQueue().deps)
    await expect(recording.done).rejects.toThrow('The chosen range has no history to record')
    expect(controller.calls).toEqual([])
  })

  it('truncates at the deadline even when no animation frame runs', async () => {
    vi.useFakeTimers()
    const controller = fakeController()
    const frames = frameQueue()
    const recording = recordClip(controller, { fromT: JAN_5, toT: FEB_1, speed: 0.5 }, frames.deps)
    await vi.advanceTimersByTimeAsync(CLIP_MAX_WALL_MS)
    expect((await recording.done)?.truncated).toBe(true)
  })
})

describe('saveBlob', () => {
  it('clicks a download link and revokes the URL after 60 s', async () => {
    vi.useFakeTimers()
    const create = vi.fn(() => 'blob:clip')
    const revoke = vi.fn()
    vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: create, revokeObjectURL: revoke }))
    const clicks: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download)
    })
    saveBlob(new Blob(['x']), 'clip.mp4')
    expect(clicks).toEqual(['clip.mp4'])
    await vi.advanceTimersByTimeAsync(59_999)
    expect(revoke).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(revoke).toHaveBeenCalledWith('blob:clip')
    click.mockRestore()
  })
})
