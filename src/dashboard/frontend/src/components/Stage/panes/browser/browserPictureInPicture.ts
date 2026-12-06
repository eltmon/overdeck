// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/web/src/browser/serverPictureInPicture.ts @ 412e22335cdf32d082a5acc826ccb790976e7985
/**
 * Picture-in-picture of the live stream canvas (PAN-6039, FR-15, T3-27). Overdeck already owns
 * the painted canvas, so this adaptation keeps t3code's captureStream → hidden video → native
 * picture-in-picture path and does not open a second server stream.
 */
import { toast } from 'sonner'

export const PICTURE_IN_PICTURE_UNAVAILABLE = 'Picture in picture is not available in this browser'

let closeActive: (() => void) | null = null

export async function startPictureInPicture(canvas: HTMLCanvasElement): Promise<void> {
  closeActive?.()
  closeActive = null
  if (
    document.pictureInPictureEnabled !== true ||
    typeof canvas.captureStream !== 'function' ||
    typeof HTMLVideoElement.prototype.requestPictureInPicture !== 'function'
  ) {
    toast(PICTURE_IN_PICTURE_UNAVAILABLE)
    throw new Error(PICTURE_IN_PICTURE_UNAVAILABLE)
  }

  const stream = canvas.captureStream()
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.srcObject = stream
  video.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.append(video)

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    video.removeEventListener('leavepictureinpicture', close)
    for (const track of stream.getTracks()) track.stop()
    video.srcObject = null
    video.remove()
    if (closeActive === close) closeActive = null
  }
  closeActive = close

  try {
    await video.play()
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
      await new Promise<void>((resolve) => video.addEventListener('loadedmetadata', () => resolve(), { once: true }))
    }
    video.addEventListener('leavepictureinpicture', close)
    await video.requestPictureInPicture()
  } catch (error) {
    close()
    throw error
  }
}
