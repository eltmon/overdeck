/**
 * Timelapse clip recording (PAN-6708): plays a date range at a speed and
 * records the player's capture stream with MediaRecorder.
 *
 * - The mime type is the first of CLIP_MIME_TYPES the browser can record:
 *   MP4 (H.264) where supported, otherwise WebM.
 * - A clip ends when playback reaches `toT`, when history ends, when stop()
 *   is called (the file is kept) or after CLIP_MAX_WALL_MS of wall time
 *   (kept, `truncated: true`). cancel() discards it.
 * - The player's time, speed and play state are restored afterwards.
 * - Frames are checked on animation frames, so a hidden tab stalls the clip
 *   until it is visible again.
 */

export const CLIP_MIME_TYPES = ['video/mp4;codecs=avc1.640033', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'] as const
export const CLIP_FPS = 30
export const CLIP_MAX_WALL_MS = 300_000
const TIMESLICE_MS = 1000
const REVOKE_AFTER_MS = 60_000

/** The first clip type the browser can record, or null when it cannot record any (or has no MediaRecorder). */
export function pickClipMimeType(isTypeSupported?: ((type: string) => boolean) | null): string | null {
  const check =
    isTypeSupported === undefined
      ? (globalThis as { MediaRecorder?: { isTypeSupported?: (type: string) => boolean } }).MediaRecorder?.isTypeSupported?.bind(
          (globalThis as { MediaRecorder?: unknown }).MediaRecorder,
        )
      : isTypeSupported
  if (!check) return null
  return CLIP_MIME_TYPES.find((type) => check(type)) ?? null
}

export function clipBitsPerSecond(width: number, height: number, fps: number): number {
  return Math.min(16e6, Math.max(2.5e6, width * height * fps * 0.05))
}

function utcDate(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 10)
}

/** `<slug>-timelapse-<from>-to-<to>.<mp4|webm>`, dates in UTC; `t` values are seconds. */
export function clipFileName(label: string, fromT: number, toT: number, mimeType: string): string {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'timelapse'
  const ext = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm'
  return `${slug}-timelapse-${utcDate(fromT)}-to-${utcDate(toT)}.${ext}`
}

/** Structural, so this file needs no `@overdeck/timelapse` import. */
export interface ClipController {
  play(): void
  pause(): void
  seek(t: number): void
  setSpeed(x: number): void
  getStats(): { t: number; endT: number; playing: boolean; speed: number; startT?: number }
  startCapture(options?: { fps?: number; maxWidth?: number }): { stream: MediaStream; width: number; height: number; stop(): void }
}

export interface ClipRequest {
  fromT: number
  toT: number
  speed: number
}

export interface ClipResult {
  blob: Blob
  mimeType: string
  truncated: boolean
}

export interface ClipRecording {
  /** The clip, or null when cancelled. */
  done: Promise<ClipResult | null>
  /** Ends the clip now and keeps the file. */
  stop(): void
  /** Ends the clip now and discards it. */
  cancel(): void
}

export interface ClipDeps {
  MediaRecorder: typeof MediaRecorder
  requestAnimationFrame(cb: FrameRequestCallback): number
  cancelAnimationFrame(id: number): void
  now(): number
}

function defaultDeps(): ClipDeps {
  return {
    MediaRecorder: globalThis.MediaRecorder,
    requestAnimationFrame: (cb) => globalThis.requestAnimationFrame(cb),
    cancelAnimationFrame: (id) => globalThis.cancelAnimationFrame(id),
    now: () => performance.now(),
  }
}

type EndReason = 'kept' | 'truncated' | 'cancelled'

export function recordClip(controller: ClipController, request: ClipRequest, overrides: Partial<ClipDeps> = {}): ClipRecording {
  const deps: ClipDeps = { ...defaultDeps(), ...overrides }
  const previous = controller.getStats()
  let resolveDone!: (result: ClipResult | null) => void
  let rejectDone!: (error: unknown) => void
  const done = new Promise<ClipResult | null>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const mimeType = pickClipMimeType(deps.MediaRecorder?.isTypeSupported?.bind(deps.MediaRecorder) ?? null)
  if (!mimeType) {
    rejectDone(new Error('This browser cannot record video'))
    return { done, stop() {}, cancel() {} }
  }

  const restore = (): void => {
    controller.pause()
    controller.seek(previous.t)
    controller.setSpeed(previous.speed)
    if (previous.playing) controller.play()
  }

  controller.pause()
  controller.seek(request.fromT)
  controller.setSpeed(request.speed)
  let capture: ReturnType<ClipController['startCapture']>
  let recorder: MediaRecorder
  try {
    capture = controller.startCapture({ fps: CLIP_FPS })
    recorder = new deps.MediaRecorder(capture.stream, {
      mimeType,
      videoBitsPerSecond: clipBitsPerSecond(capture.width, capture.height, CLIP_FPS),
    })
  } catch (error) {
    restore()
    rejectDone(error)
    return { done, stop() {}, cancel() {} }
  }

  const chunks: Blob[] = []
  let ended = false
  let rafId = 0
  recorder.addEventListener('dataavailable', (event) => {
    const data = (event as BlobEvent).data
    if (data && data.size > 0) chunks.push(data)
  })

  const finish = (reason: EndReason, error?: unknown): void => {
    if (ended) return
    ended = true
    if (rafId !== 0) deps.cancelAnimationFrame(rafId)
    rafId = 0
    controller.pause()
    const settle = (): void => {
      capture.stop()
      restore()
      if (error !== undefined) rejectDone(error)
      else if (reason === 'cancelled') resolveDone(null)
      else resolveDone({ blob: new Blob(chunks, { type: mimeType.split(';')[0] }), mimeType, truncated: reason === 'truncated' })
    }
    if (recorder.state === 'inactive') {
      settle()
      return
    }
    recorder.addEventListener('stop', settle, { once: true })
    recorder.stop()
  }

  recorder.addEventListener('error', (event) => {
    const error = (event as Event & { error?: unknown }).error
    finish('kept', error instanceof Error ? error : new Error('Recording failed'))
  })

  const startedAt = deps.now()
  const tick = (): void => {
    rafId = 0
    if (ended) return
    const stats = controller.getStats()
    if (stats.t >= request.toT || (!stats.playing && stats.t >= stats.endT)) {
      finish('kept')
      return
    }
    if (deps.now() - startedAt >= CLIP_MAX_WALL_MS) {
      finish('truncated')
      return
    }
    rafId = deps.requestAnimationFrame(tick)
  }

  recorder.start(TIMESLICE_MS)
  controller.play()
  rafId = deps.requestAnimationFrame(tick)

  return {
    done,
    stop: () => finish('kept'),
    cancel: () => finish('cancelled'),
  }
}

/** Saves `blob` as `fileName` through an object URL and a download link; the URL is revoked after 60 s. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS)
}
