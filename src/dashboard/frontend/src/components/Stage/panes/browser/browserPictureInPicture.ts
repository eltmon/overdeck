/**
 * Picture-in-picture of the stream (PAN-6039, FR-15, T3-27): canvas → `captureStream()` →
 * `<video>` → `requestPictureInPicture()`. Stub of the chrome shell (§6.6): the `pip` item fills it.
 */
export function startPictureInPicture(_canvas: HTMLCanvasElement): Promise<void> {
  return Promise.resolve() // overdeck:p3-stub
}
