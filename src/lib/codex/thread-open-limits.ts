/**
 * How long the parts of one Codex message may take (PAN-8349), in one place without imports: the host waits by them,
 * and the sender's deadline must be longer than their sum. A sender that gives up earlier reports a failure for a
 * message that still runs.
 */

/** How long opening a thread waits for another process to let go of it, and how often it asks. */
export const ACTIVE_WRITER_WAIT_MS = 10_000;
export const ACTIVE_WRITER_RETRY_MS = 500;

/** The host sends the prompt without memory after this long. */
export const CODEX_PROMPT_MEMORY_TIMEOUT_MS = 1_500;

/** For the requests themselves, on a busy machine. */
const REQUESTS_MS = 8_000;

/** When the sender of a message to the host gives up. */
export const CODEX_MESSAGE_TIMEOUT_MS = ACTIVE_WRITER_WAIT_MS + CODEX_PROMPT_MEMORY_TIMEOUT_MS + REQUESTS_MS;
