/**
 * Settings-section deep-linking (PAN-1600).
 *
 * Other surfaces (e.g. the app-bar Low-cost mode pill) ask the Settings page to
 * scroll to a specific section. Two cases must both work:
 *   1. Settings isn't mounted yet → the page reads the pending intent on mount.
 *   2. Settings is already open → the page reacts to the live event.
 * Using both a sessionStorage intent AND a window event covers both reliably.
 */

import { SETTINGS_PLACES } from '@overdeck/contracts';

export const SETTINGS_SECTION_INTENT_KEY = 'overdeck.settingsSection';
export const SETTINGS_SECTION_EVENT = 'overdeck:settings-section';

/** Request that the Settings page scroll to `sectionId`, navigating if needed. */
export function requestSettingsSection(sectionId: string): void {
  try {
    sessionStorage.setItem(SETTINGS_SECTION_INTENT_KEY, sectionId);
  } catch {
    // sessionStorage unavailable (private mode) — the live event still works.
  }
  window.dispatchEvent(new CustomEvent(SETTINGS_SECTION_EVENT, { detail: sectionId }));
}

/** Read and clear any pending section intent (Settings clears it when it is mounted). */
export function consumePendingSettingsSection(): string | null {
  try {
    const id = sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY);
    if (id) sessionStorage.removeItem(SETTINGS_SECTION_INTENT_KEY);
    return id;
  } catch {
    return null;
  }
}

/** A Settings section id from a URL hash (`#provider-openai` → `provider-openai`), or null (PAN-6733). */
export function settingsSectionFromHash(hash: string): string | null {
  const match = /^#([a-z0-9][a-z0-9-]*)$/.exec(hash);
  return match ? match[1]! : null;
}

/** The section Settings scrolls to on mount: a pending in-app request first, else the URL hash (PAN-6733). Only reads. */
export function initialSettingsSection(hash: string): string | null {
  let pending: string | null = null;
  try {
    pending = sessionStorage.getItem(SETTINGS_SECTION_INTENT_KEY);
  } catch {
    // sessionStorage unavailable (private mode).
  }
  return pending || settingsSectionFromHash(hash);
}

/**
 * Call `onSection` for each live request while Settings is mounted. The request is consumed as it is
 * handled, so a later mount or `/settings#<id>` load cannot replay it (PAN-6770).
 */
export function subscribeSettingsSection(onSection: (sectionId: string) => void): () => void {
  const handler = (event: Event) => {
    const id = (event as CustomEvent<string>).detail;
    if (!id) return;
    consumePendingSettingsSection();
    onSection(id);
  };
  window.addEventListener(SETTINGS_SECTION_EVENT, handler);
  return () => window.removeEventListener(SETTINGS_SECTION_EVENT, handler);
}

/**
 * Show Settings scrolled to `sectionId` from any page (PAN-4869): a dialog opened
 * by the Anywhere dialog host may sit over another tab. Uses the URL door, as
 * openSessionVaultSettings does. `null` opens the top of the page (PAN-7826).
 */
export function openSettingsSection(sectionId: string | null): void {
  const alreadyOpen = window.location.pathname === '/settings';
  if (sectionId !== null) requestSettingsSection(sectionId);
  else if (alreadyOpen) requestSettingsSection(SETTINGS_PLACES[0].id);
  if (alreadyOpen) return;
  window.history.pushState({ tab: 'settings' }, '', '/settings');
  window.dispatchEvent(new PopStateEvent('popstate'));
}
