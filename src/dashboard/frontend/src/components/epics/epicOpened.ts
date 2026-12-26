/**
 * When each epic's page was last opened, in this browser only (PAN-7139 D-10).
 * It decides order in the Workspaces section and which epic takes a ticket that
 * is in two. The server does not know what a browser shows.
 */
import { create } from 'zustand';

const STORAGE_KEY = 'overdeck.ui.epicOpenedAt';
const MAX_KEYS = 50;

function read(): Record<string, number> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
  } catch {
    return {};
  }
}

export const useEpicOpened = create<{ openedAt: Readonly<Record<string, number>> }>(() => ({ openedAt: read() }));

export function noteEpicOpened(key: string, now = Date.now()): void {
  const all = { ...useEpicOpened.getState().openedAt, [key.toUpperCase()]: now };
  const openedAt = Object.fromEntries(Object.entries(all).sort(([, a], [, b]) => b - a).slice(0, MAX_KEYS));
  useEpicOpened.setState({ openedAt });
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(openedAt));
  } catch { /* storage unavailable: the order lasts until reload */ }
}
