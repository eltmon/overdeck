/**
 * PAN-8472: whether there is memory enough to start or resume an agent that
 * somebody wrote to. The test is the memory governor's, as for the other
 * automatic starts. CPU pressure never refuses a start, so a hold for the CPU
 * alone does not count. Unknown memory and a check that fails are not a yes:
 * the caller waits and asks again.
 */
export interface StartMemoryAnswer {
  allows: boolean;
  /** The reading behind the answer, for a log line or a journal entry. */
  detail: string;
}

export async function memoryAllowsStart(): Promise<StartMemoryAnswer> {
  try {
    // Loaded on demand: a static import of the governor closes an import cycle.
    const { assessMemoryPressure } = await import('./memory-governor.js');
    const { band, availableBytes, thresholds, trigger } = await assessMemoryPressure();
    if (availableBytes === null) return { allows: false, detail: 'available memory unknown' };
    // The trigger can still name the CPU after memory fell too, so the reading is judged as well.
    const onlyCpuHolds = trigger?.kind === 'cpu' && availableBytes >= thresholds.warningBytes;
    return {
      allows: band === 'ok' || onlyCpuHolds,
      detail: `band ${band}, ${Math.round(availableBytes / 1048576)} MiB available`,
    };
  } catch (err) {
    return { allows: false, detail: `the memory check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
