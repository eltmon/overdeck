/**
 * The `Default/Preferences` file of a browser partition. Overdeck edits it only while the
 * partition's Chromium is not running: before a launch.
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ProfilePreferences {
  /** The file's text; null when there is no file. */
  readonly text: string | null;
  /** The parsed object; undefined when there is no file or it holds no JSON object. */
  readonly preferences: Record<string, unknown> | undefined;
}

/** Reads the partition's preferences. Throws on a read error other than a missing file. */
export async function readProfilePreferences(partitionDirectory: string): Promise<ProfilePreferences> {
  let text: string;
  try {
    text = await readFile(join(partitionDirectory, 'Default', 'Preferences'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { text: null, preferences: undefined };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return { text, preferences: isObject(parsed) ? parsed : undefined };
  } catch {
    return { text, preferences: undefined };
  }
}

/** Replaces the partition's preferences through `Preferences.tmp`; `Default` must exist. */
export async function writeProfilePreferences(
  partitionDirectory: string,
  preferences: Record<string, unknown>,
): Promise<void> {
  const directory = join(partitionDirectory, 'Default');
  const temporary = join(directory, 'Preferences.tmp');
  await writeFile(temporary, JSON.stringify(preferences), { mode: 0o600 });
  await rename(temporary, join(directory, 'Preferences'));
}

/** Removes stored web push subscriptions, for which Chromium connects to Google at every start. */
export async function dropPushSubscriptions(partitionDirectory: string): Promise<void> {
  const { preferences } = await readProfilePreferences(partitionDirectory);
  const gcm = preferences?.gcm;
  if (!preferences || !isObject(gcm)) return;
  const { push_messaging_application_id_map: subscriptions, ...rest } = gcm;
  if (!isObject(subscriptions) || Object.keys(subscriptions).length === 0) return;
  await writeProfilePreferences(partitionDirectory, { ...preferences, gcm: rest });
}
