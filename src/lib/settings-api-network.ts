/** PAN-7396: the `network` block of the settings API, kept out of settings-api.ts (a god file). */
import { DATA_MODE_SETTINGS, isDataModeSetting, type NormalizedNetworkConfig, type YamlNetworkConfig } from './network/config.js';
import type { DataModeSetting } from './network/data-mode.js';

export interface ApiNetworkConfig {
  data_mode?: DataModeSetting;
}

export function validateNetworkSettings(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('network must be an object');
    return;
  }
  const { data_mode: mode } = value as { data_mode?: unknown };
  if (mode !== undefined && !isDataModeSetting(mode)) errors.push(`network.data_mode must be one of: ${DATA_MODE_SETTINGS.join(', ')}`);
}

/** Older test mocks of the config have no `network`. */
export function networkSettingsFromConfig(config: NormalizedNetworkConfig | undefined): ApiNetworkConfig {
  return { data_mode: config?.dataMode ?? 'normal' };
}

/** Written only when it is or was changed, so other saves do not add the key everywhere. */
export function networkConfigForSave(settings: ApiNetworkConfig | undefined, current: NormalizedNetworkConfig | undefined): YamlNetworkConfig | undefined {
  const mode = settings?.data_mode;
  return mode === undefined || mode === (current?.dataMode ?? 'normal') ? undefined : { data_mode: mode };
}
