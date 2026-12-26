/** One `GET /api/settings` for the readers that overlap while the page starts (PAN-7369). */
import type { SettingsConfig } from '../components/Settings/types';
import { fetchWithTimeout } from './apiFetch';

/** A busy server can take a while after its start; without a limit, a hung read would hold every later reader. */
const TIMEOUT_MS = 60_000;

let underWay: Promise<SettingsConfig | null> | null = null;

/**
 * Joins a read that is under way, and never reuses an answer that has arrived.
 * For readers at the page start. A reader that must see a save it just made
 * needs a request of its own, because a joined one can be older. Gives `null` for an answer
 * that is not OK and rejects when there is no answer. The object is shared by
 * all joined readers, so do not change it.
 */
export function readSettings(): Promise<SettingsConfig | null> {
  underWay ??= fetchWithTimeout('/api/settings', { timeoutMs: TIMEOUT_MS })
    .then(async (res) => (res.ok ? await res.json() as SettingsConfig : null))
    .finally(() => { underWay = null; });
  return underWay;
}
