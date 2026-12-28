/**
 * PAN-7775: all workspaces of a project are worktrees of one clone and share its refs. When two fetches run there at the same
 * time, git refuses one of them, although the other has just brought what it wanted: the next try succeeds at once.
 *
 * Only for a fetch, which can be repeated without harm. A refused push says that the remote has moved.
 */
const WAITS_MS = [100, 200, 400, 800];

/** git ends with the same exit code for every failure of a fetch, so only its text says which one it was. */
const LOCKED = /cannot lock ref '[^']+': (?:is at [0-9a-f]+ but expected|reference already exists)|Unable to create '[^']+\.lock': File exists/;

function isLocked(error: unknown): boolean {
  const { message, stderr } = (error ?? {}) as { message?: unknown; stderr?: unknown };
  return LOCKED.test(`${String(message ?? '')}\n${String(stderr ?? '')}`);
}

/**
 * Runs a fetch, and again when another git held the lock of a ref: 5 times within 1.5 seconds. Every other failure, and the
 * last refusal, is thrown as it came.
 */
export async function fetchAgain<T>(run: () => Promise<T>): Promise<T> {
  for (const waitMs of WAITS_MS) {
    try {
      return await run();
    } catch (error) {
      if (!isLocked(error)) throw error;
      await new Promise<void>((resolve) => { setTimeout(resolve, waitMs); });
    }
  }
  return run();
}
