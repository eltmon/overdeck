/**
 * PAN-5019 D-7: the per-phone notification preferences store at
 * `<OVERDECK_HOME>/push/phone-preferences.json`.
 *
 * Keyed by `clientId`, not the access-token record itself, so a re-pair (a new
 * token record, same `clientId`) keeps the phone's preferences. The phone is
 * the source of truth: a missing, corrupt or unreadable file reads as "no
 * prefs" — fail open, so notifications keep flowing (NFR-1) — with one
 * `console.warn` for a corrupt file, and the next write replaces it. Cached in
 * memory after the first read; every write updates the cache in place.
 *
 * PAN-5022 D-5: next to each phone's prefs the file keeps a source
 * `{ tokenId, revision }` (top-level `sources` map, still `v: 1`; PAN-5019 code
 * ignores it). A write whose source has the stored source's `tokenId` and a
 * revision at or below the stored one is skipped as `'stale'`, so a relayed box
 * that arrives late never replaces newer prefs from the same phone token.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parsePhoneNotificationPreferences, type PhoneNotificationPreferences } from '@overdeck/contracts';
import { listActiveRecordsOfKind } from '../access-tokens.js';
import { pushDir } from './vapid-keys.js';

const PHONE_PREFERENCES_FILENAME = 'phone-preferences.json';

interface StoreFile {
  v: 1;
  phones: Record<string, unknown>;
  sources?: Record<string, PhonePrefsSource>;
}

/** Where a write's prefs came from (PAN-5022 D-5): the phone's access-token record id and its prefs revision. */
export interface PhonePrefsSource {
  readonly tokenId: string;
  readonly revision: number;
}

interface StoreContents {
  prefs: Map<string, PhoneNotificationPreferences>;
  sources: Map<string, PhonePrefsSource>;
}

let writeQueue: Promise<unknown> = Promise.resolve();
let cache: Map<string, PhoneNotificationPreferences> | null = null;

export function phonePreferencesPath(): string {
  return join(pushDir(), PHONE_PREFERENCES_FILENAME);
}

function activePhoneClientIds(): Set<string> {
  return new Set(listActiveRecordsOfKind('phone').flatMap((record) => (record.clientId ? [record.clientId] : [])));
}

const emptyContents = (): StoreContents => ({ prefs: new Map(), sources: new Map() });

/** A missing or malformed `sources` map reads as empty; a malformed entry is dropped (D-5). */
function parseSources(value: unknown): Map<string, PhonePrefsSource> {
  const sources = new Map<string, PhonePrefsSource>();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return sources;
  for (const [clientId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { tokenId, revision } = entry as Record<string, unknown>;
    if (typeof tokenId !== 'string' || tokenId === '') continue;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) continue;
    sources.set(clientId, { tokenId, revision });
  }
  return sources;
}

async function readStore(): Promise<StoreContents> {
  const path = phonePreferencesPath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyContents();
    console.warn(`[push] phone preferences file ${path} is unreadable; treating as empty:`, error instanceof Error ? error.message : error);
    return emptyContents();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(`[push] phone preferences file ${path} is not valid JSON; treating as empty:`, error instanceof Error ? error.message : error);
    return emptyContents();
  }
  const phones = (parsed as Partial<StoreFile> | null)?.phones;
  if (phones === null || typeof phones !== 'object' || Array.isArray(phones)) {
    console.warn(`[push] phone preferences file ${path} has no phones map; treating as empty`);
    return emptyContents();
  }
  const prefs = new Map<string, PhoneNotificationPreferences>();
  for (const [clientId, value] of Object.entries(phones)) {
    const parsedPrefs = parsePhoneNotificationPreferences(value);
    if (parsedPrefs) prefs.set(clientId, parsedPrefs);
  }
  return { prefs, sources: parseSources((parsed as Partial<StoreFile>).sources) };
}

async function writeStore(contents: StoreContents): Promise<void> {
  const dir = pushDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `${PHONE_PREFERENCES_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  const body: StoreFile = { v: 1, phones: Object.fromEntries(contents.prefs), sources: Object.fromEntries(contents.sources) };
  try {
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, phonePreferencesPath());
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  cache = new Map(contents.prefs);
}

/** Cached after the first read; a missing, corrupt or unreadable file reads as an empty map (D-7). */
export function loadPhoneNotificationPreferences(): Promise<ReadonlyMap<string, PhoneNotificationPreferences>> {
  if (cache) return Promise.resolve(cache);
  const run = writeQueue.then(() => readStore());
  return run.then((contents) => {
    cache ??= contents.prefs;
    return cache;
  });
}

/**
 * Stores prefs for `clientId`, pruning clientIds with no active phone record; mode 0600; atomic.
 * D-5: skips (`'stale'`) a write whose source has the stored source's tokenId and a revision ≤ the
 * stored one. A write with a source records it; a write without one removes the stored source.
 */
export function setPhoneNotificationPreferences(
  clientId: string,
  prefs: PhoneNotificationPreferences,
  source?: PhonePrefsSource,
): Promise<'stored' | 'stale'> {
  const run = writeQueue.then(async (): Promise<'stored' | 'stale'> => {
    const current = await readStore();
    const stored = current.sources.get(clientId);
    if (source && stored && stored.tokenId === source.tokenId && stored.revision >= source.revision) return 'stale';
    current.prefs.set(clientId, prefs);
    if (source) current.sources.set(clientId, { tokenId: source.tokenId, revision: source.revision });
    else current.sources.delete(clientId);
    const active = activePhoneClientIds();
    for (const map of [current.prefs, current.sources]) {
      for (const existingClientId of [...map.keys()]) {
        if (existingClientId !== clientId && !active.has(existingClientId)) map.delete(existingClientId);
      }
    }
    await writeStore(current);
    return 'stored';
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

/** Tests only. */
export function resetPhoneNotificationPreferencesCacheForTests(): void {
  cache = null;
  writeQueue = Promise.resolve();
}
