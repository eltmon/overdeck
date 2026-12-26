/** PAN-7396: `network.data_mode` as `startDataModeWatch` reads it. Apart from data-mode.ts, which every network call loads. */
import { loadConfigNoMigration } from '../config-yaml.js';
import { type DataModeSetting, dataModeState, refreshDataMode } from './data-mode.js';

/** Cached by the config file's time stamp, so asking again each check costs a stat. */
export async function readDataModeSetting(): Promise<DataModeSetting> {
  return (await loadConfigNoMigration()).config.network.dataMode;
}

/** After a Settings save, so the new mode applies now and not at the next check. The save stands also when this fails. */
export async function applyDataModeSetting(): Promise<void> {
  try {
    if (await readDataModeSetting() !== dataModeState().setting) await refreshDataMode(readDataModeSetting);
  } catch (error) {
    console.warn(`[network] the data mode applies at the next check: ${error instanceof Error ? error.message : String(error)}`);
  }
}
