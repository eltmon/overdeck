/**
 * PAN-7625: lets time pass on a fake clock while the code under test really reads and writes files.
 *
 * A fake clock that is moved in one go runs ahead of the disk: the code writes when a pause began, and by the time the file
 * is there the clock is long past its end. So the clock moves in steps, and each step waits until no file operation is open.
 * Fake `setTimeout` and `Date`, and leave `setImmediate` as it is.
 */
import { vi } from 'vitest'

// Closing a file handle, as `appendFile` does at its end, is a `CloseReq` and not an `FSReq`.
const fileOperationsOpen = (): boolean => process.getActiveResourcesInfo().some((name) => name.startsWith('FSReq') || name === 'CloseReq')

/** Everything that is ready runs, also what follows a file operation. */
export async function untilDiskIsQuiet(): Promise<void> {
  for (let quiet = 0; quiet < 10; quiet = fileOperationsOpen() ? 0 : quiet + 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

export async function passTime(ms: number, stepMs = 250): Promise<void> {
  await untilDiskIsQuiet()
  for (let left = ms; left > 0; left -= stepMs) {
    await vi.advanceTimersByTimeAsync(Math.min(stepMs, left))
    await untilDiskIsQuiet()
  }
}
