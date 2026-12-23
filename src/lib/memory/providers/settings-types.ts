/** The provider part of the memory settings. A leaf module, so `memory/settings.ts` does not reach the cost and agent modules through `types.ts` (lint:circular). */
export interface ExtractionProviderTarget {
  provider: string;
  model: string;
}

export interface MemoryProviderSettings {
  provider?: string;
  model?: string;
  perDayCostCapUsd?: number;
  fallbackChain?: ExtractionProviderTarget[];
}
