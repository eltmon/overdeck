/**
 * The address that opens **Add people** with the people of one Slack channel or Google Chat space
 * (PAN-7895): `/settings?add-people=<provider>&install=<workspaceId>&place=<place id>#anywhere-integrations`.
 *
 * This file is the only code that writes or reads it. It holds ids only and gives no right: the page
 * asks for the usual dashboard sign-in, and **Allow** stays a click for each person. The address is read
 * once, by `AnywhereDialogHost`; after that the target lives in this store until the picker closes.
 */
import { create } from 'zustand';

import { openSettingsSection } from '../../../lib/settingsSection';

export interface AddPeopleTarget {
  readonly provider: 'slack' | 'google-chat';
  readonly workspaceId: string;
  readonly place: string;
}

const SECTION = 'anywhere-integrations';
const PARAMETERS = ['add-people', 'install', 'place'] as const;
const WORKSPACE_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
/** The shapes that the members route takes (`src/lib/config-yaml/integrations.ts`). */
const PLACE_ID_RES: Readonly<Record<AddPeopleTarget['provider'], RegExp>> = {
  slack: /^[CDG][A-Z0-9]{2,31}$/,
  'google-chat': /^[0-9A-Za-z_-]{1,64}$/,
};

export function addPeoplePath({ provider, workspaceId, place }: AddPeopleTarget): string {
  const query = new URLSearchParams({ 'add-people': provider, install: workspaceId, place });
  return `/settings?${query.toString()}#${SECTION}`;
}

/** The target in this page load's address, or null when it is absent or malformed. A pure read. */
export function readAddPeopleLink(): AddPeopleTarget | null {
  if (window.location.pathname !== '/settings') return null;
  const params = new URLSearchParams(window.location.search);
  const provider = params.get('add-people');
  const workspaceId = params.get('install') ?? '';
  const place = params.get('place') ?? '';
  if (provider !== 'slack' && provider !== 'google-chat') return null;
  return WORKSPACE_ID_RE.test(workspaceId) && PLACE_ID_RES[provider].test(place) ? { provider, workspaceId, place } : null;
}

/** Removes the three parameters from the address bar, keeping other parameters, the hash and history state. */
export function stripAddPeopleLink(): void {
  const params = new URLSearchParams(window.location.search);
  for (const name of PARAMETERS) params.delete(name);
  const query = params.toString();
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
}

interface AddPeopleState {
  readonly target: AddPeopleTarget | null;
  open(target: AddPeopleTarget): void;
  close(): void;
}

export const useAddPeopleStore = create<AddPeopleState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));

/** Shows the people of one place from any page, without loading the dashboard again. */
export function openAddPeople(target: AddPeopleTarget): void {
  useAddPeopleStore.getState().open(target);
  openSettingsSection(SECTION);
}
