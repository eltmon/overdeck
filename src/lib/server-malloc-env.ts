/**
 * PAN-7253: the malloc setting of the dashboard server.
 *
 * Every program the server starts itself makes the kernel copy the page tables of the server's memory outside
 * the JavaScript heap while the main thread waits. Much of that memory was only used for a moment, for the bytes
 * of a file. glibc gives a large block back to the system when it is freed, but by default it raises its limit for
 * "large" (128 KB at first, up to 32 MB) each time such a block is freed. From then on those blocks stay in the
 * process. Naming the limit keeps it where it is.
 *
 * glibc reads it once, when the process starts, so the launcher must set it. Other C libraries ignore it.
 */
export const SERVER_MALLOC_ENV = { MALLOC_MMAP_THRESHOLD_: '131072' } as const;

/** The setting is for the server alone: agents, terminals and tools must not inherit it. */
export function dropServerMallocEnv(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(SERVER_MALLOC_ENV)) delete env[name];
}
