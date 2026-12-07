import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PICTURE_IN_PICTURE_UNAVAILABLE, startPictureInPicture, startTabPictureInPicture } from './browserPictureInPicture'

const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))

const requestPictureInPicture = vi.fn()
const stopTrack = vi.fn()

beforeEach(() => {
  toast.mockReset()
  requestPictureInPicture.mockReset().mockResolvedValue({})
  stopTrack.mockReset()
  Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: true })
  Object.defineProperty(HTMLVideoElement.prototype, 'requestPictureInPicture', {
    configurable: true,
    value: requestPictureInPicture,
  })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(HTMLMediaElement.HAVE_METADATA)
})

afterEach(() => vi.restoreAllMocks())

describe('startPictureInPicture', () => {
  it('captures the stream canvas and opens the hidden video in picture in picture', async () => {
    const canvas = document.createElement('canvas')
    const stream = new MediaStream()
    Object.defineProperty(stream, 'getTracks', {
      configurable: true,
      value: vi.fn(() => [{ stop: stopTrack }] as MediaStreamTrack[]),
    })
    const captureStream = vi.fn(() => stream)
    canvas.captureStream = captureStream

    await startPictureInPicture(canvas)

    expect(captureStream).toHaveBeenCalledOnce()
    expect(requestPictureInPicture).toHaveBeenCalledOnce()
    const video = document.body.querySelector('video')
    expect(video?.srcObject).toBeTruthy()
    video?.dispatchEvent(new Event('leavepictureinpicture'))
    expect(stopTrack).toHaveBeenCalledOnce()
    expect(video?.isConnected).toBe(false)
  })

  it('rejects with the unsupported-browser toast when picture in picture is disabled', async () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: false })
    const canvas = document.createElement('canvas')

    await expect(startPictureInPicture(canvas)).rejects.toThrow(PICTURE_IN_PICTURE_UNAVAILABLE)
    expect(toast).toHaveBeenCalledWith(PICTURE_IN_PICTURE_UNAVAILABLE)
  })
})

describe('startTabPictureInPicture (PAN-6050 WI-16, D-18)', () => {
  const streamCanvas = () => {
    const canvas = document.createElement('canvas')
    const stream = new MediaStream()
    Object.defineProperty(stream, 'getTracks', { configurable: true, value: vi.fn(() => [{ stop: stopTrack }] as MediaStreamTrack[]) })
    canvas.captureStream = vi.fn(() => stream)
    return canvas
  }

  it('opens the desktop window for a native tab', async () => {
    const openPictureInPicture = vi.fn()
    await startTabPictureInPicture({ tabId: 't1', native: true, canvas: null, bridge: { openPictureInPicture } })
    expect(openPictureInPicture).toHaveBeenCalledWith('t1')
    expect(requestPictureInPicture).not.toHaveBeenCalled()
  })

  it('keeps the video path for a streamed tab and never calls the bridge (ac4)', async () => {
    const openPictureInPicture = vi.fn()
    await startTabPictureInPicture({ tabId: 't1', native: false, canvas: streamCanvas(), bridge: { openPictureInPicture } })
    expect(requestPictureInPicture).toHaveBeenCalledOnce()
    expect(openPictureInPicture).not.toHaveBeenCalled()
    document.body.querySelector('video')?.dispatchEvent(new Event('leavepictureinpicture'))
  })
})
