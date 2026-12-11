/**
 * Which extension runtime a browser context has (PAN-6048). A leaf module, so the tab chrome
 * features reach their partition's runtime without importing the host or its seams. The host
 * seam registers each runtime when its partition opens; a closed context is dropped with it.
 */
import type { BrowserContext } from 'playwright-core';

import type { PartitionExtensionRuntime } from './partition-runtime.js';

const runtimes = new WeakMap<BrowserContext, Promise<PartitionExtensionRuntime>>();

export function registerExtensionRuntime(context: BrowserContext, runtime: Promise<PartitionExtensionRuntime>): void {
  runtimes.set(context, runtime);
}

/** The runtime of the context's partition, or null (an isolated context, or none opened yet). */
export async function extensionRuntimeFor(context: BrowserContext): Promise<PartitionExtensionRuntime | null> {
  return (await runtimes.get(context)?.catch(() => null)) ?? null;
}
