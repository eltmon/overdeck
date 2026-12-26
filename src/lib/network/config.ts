/** `network:` block in ~/.overdeck/config.yaml (PAN-7396). Global layer only: the link belongs to the machine. */
import type { DataModeSetting } from './data-mode.js';

export interface YamlNetworkConfig {
  data_mode?: string;
}

export interface NormalizedNetworkConfig {
  dataMode: DataModeSetting;
}

export const DATA_MODE_SETTINGS: readonly DataModeSetting[] = ['auto', 'normal', 'low'];
/** Full speed on every connection, hotspots too. Saving data is the operator's choice. */
export const DEFAULT_NORMALIZED_NETWORK: NormalizedNetworkConfig = { dataMode: 'normal' };

export function isDataModeSetting(value: unknown): value is DataModeSetting {
  return DATA_MODE_SETTINGS.includes(value as DataModeSetting);
}

/** Fold one layer's `network:` block. An unknown value keeps the current one: a typo must not stop the dashboard. */
export function normalizeNetworkConfig(raw: YamlNetworkConfig | null | undefined, current: NormalizedNetworkConfig): NormalizedNetworkConfig {
  return { dataMode: isDataModeSetting(raw?.data_mode) ? raw.data_mode : current.dataMode };
}
