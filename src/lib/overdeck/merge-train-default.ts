/**
 * The merge train starts on in a new installation (PAN-8474).
 *
 * The code default stays off, so an existing installation keeps what it has,
 * also "never set". What is new is decided once, by the pin of
 * `claude-permission-mode-pin.ts`: its marker then carries `mergeTrain: 'on'`.
 * Call this only after that pin, because it creates the database, and the pin
 * takes a home with a database for an old one.
 */
import { readFile } from 'node:fs/promises';
import { claudePermissionPinMarkerPath } from '../claude-permission-mode-pin.js';
import { OVERDECK_HOME } from '../paths.js';
import {
  FLYWHEEL_MERGE_TRAIN_ENABLED_KEY,
  MERGE_TRAIN_ENABLED_KEY,
  getSetting,
  setMergeTrainEnabled,
} from './control-settings.js';

/** Never throws. Writes the switch once; a stored value, on or off, always stays. */
export async function applyNewInstallMergeTrain(opts: { overdeckHome?: string } = {}): Promise<void> {
  if (!opts.overdeckHome && process.env.VITEST) return;
  try {
    const marker: unknown = JSON.parse(await readFile(claudePermissionPinMarkerPath(opts.overdeckHome ?? OVERDECK_HOME), 'utf8'));
    if ((marker as { mergeTrain?: unknown } | null)?.mergeTrain !== 'on') return;
    if (getSetting(MERGE_TRAIN_ENABLED_KEY) !== null || getSetting(FLYWHEEL_MERGE_TRAIN_ENABLED_KEY) !== null) return;
    setMergeTrainEnabled(true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    console.warn('[overdeck] Could not switch the merge train on for this new installation:', error instanceof Error ? error.message : error);
  }
}
