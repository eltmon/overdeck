/**
 * PAN-8200: where a person put their bots. Every change is a function from one layout to the next, so it can be shown at once, and made
 * again on a layout that another screen saved meanwhile.
 *
 * A layout names ids and gives access to nothing. What it names and the server does not list is not shown, but it keeps its place: the
 * rooms of a computer that is away are missing from the list and come back. What has no place yet comes last.
 */
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { EMPTY_MANAGED_BOT_LAYOUT, type ManagedBotIcon, type ManagedBotLayout, type ManagedBotLayoutView, type ManagedBotPlace, type ManagedBotPlaceKey } from '@overdeck/contracts';
import { create } from 'zustand';

import { postOnce, read } from './managedBotChatsApi';

export const MANAGED_BOT_LAYOUT_QUERY_KEY = ['managed-bot-layout'] as const;
const LAYOUT = '/api/managed-bots/layout';

export type LayoutChange = (layout: ManagedBotLayout) => ManagedBotLayout;
type Keys = readonly ManagedBotPlaceKey[];

export const folderKey = (id: string): ManagedBotPlaceKey => `folder:${id}`;
/** The id of a folder; null for a bot, a client or a room. */
export const folderOf = (key: ManagedBotPlaceKey): string | null => (key.startsWith('folder:') ? key.slice(7) : null);

/** The layout with a place for each folder and for each of `known`. */
function complete(layout: ManagedBotLayout, known: Keys): ManagedBotLayout {
  const placed = new Set(layout.places.map(({ key }) => key));
  const missing = [...layout.folders.map(({ id }) => folderKey(id)), ...known].filter((key) => !placed.has(key));
  return missing.length === 0 ? layout : { ...layout, places: [...layout.places, ...missing.map((key) => ({ key, folder: null, icon: null }))] };
}

const placeOf = (layout: ManagedBotLayout, key: ManagedBotPlaceKey): ManagedBotPlace => layout.places.find((place) => place.key === key) ?? { key, folder: null, icon: null };

/** What is shown in a folder, or outside of all of them, in order. */
export function shownIn(layout: ManagedBotLayout, known: Keys, folder: string | null): ManagedBotPlace[] {
  const here = new Set<ManagedBotPlaceKey>([...known, ...layout.folders.map(({ id }) => folderKey(id))]);
  return complete(layout, known).places.filter((place) => place.folder === folder && here.has(place.key));
}

/** Puts one beside another, in the folder of that one. */
export const putBeside = (known: Keys, key: ManagedBotPlaceKey, other: ManagedBotPlaceKey, side: 'before' | 'after'): LayoutChange => (layout) => {
  const all = complete(layout, known);
  const target = all.places.find((place) => place.key === other);
  const moved = all.places.find((place) => place.key === key);
  if (!target || !moved || key === other || (folderOf(key) !== null && target.folder !== null)) return layout;
  const places = all.places.filter((place) => place !== moved);
  places.splice(places.indexOf(target) + (side === 'after' ? 1 : 0), 0, { ...moved, folder: target.folder });
  return { ...all, places };
};

/** One step up or down among those that are shown beside it. */
export const moveBy = (known: Keys, key: ManagedBotPlaceKey, step: -1 | 1): LayoutChange => (layout) => {
  const shown = shownIn(layout, known, placeOf(layout, key).folder).map((place) => place.key);
  const other = shown[shown.indexOf(key) + step];
  return other === undefined ? layout : putBeside(known, key, other, step === -1 ? 'before' : 'after')(layout);
};

/** Puts it last in a folder, or outside of all. */
export const putInto = (known: Keys, key: ManagedBotPlaceKey, folder: string | null): LayoutChange => (layout) => {
  const all = complete(layout, known);
  if (folderOf(key) !== null || (folder !== null && !all.folders.some(({ id }) => id === folder))) return layout;
  return { ...all, places: [...all.places.filter((place) => place.key !== key), { ...placeOf(all, key), folder }] };
};

export const addFolder = (id: string, name: string): LayoutChange => (layout) => ({
  ...layout, folders: [...layout.folders, { id, name, icon: null, isFolded: false }], places: [{ key: folderKey(id), folder: null, icon: null }, ...layout.places],
});

const changeFolder = (id: string, change: Partial<ManagedBotLayout['folders'][number]>): LayoutChange => (layout) => ({ ...layout, folders: layout.folders.map((folder) => (folder.id === id ? { ...folder, ...change } : folder)) });
export const renameFolder = (id: string, name: string): LayoutChange => changeFolder(id, { name });
export const foldFolder = (id: string, isFolded: boolean): LayoutChange => changeFolder(id, { isFolded });

/** Only the folder goes. What is in it takes its place. */
export const deleteFolder = (id: string): LayoutChange => (layout) => {
  const key = folderKey(id);
  const inside = layout.places.filter((place) => place.folder === id).map((place) => ({ ...place, folder: null }));
  const outside = layout.places.filter((place) => place.folder !== id);
  return {
    folders: layout.folders.filter((folder) => folder.id !== id),
    places: outside.some((place) => place.key === key) ? outside.flatMap((place) => (place.key === key ? inside : [place])) : [...outside, ...inside],
    pins: layout.pins.filter((pin) => pin !== key),
  };
};

export const setIcon = (known: Keys, key: ManagedBotPlaceKey, icon: ManagedBotIcon | null): LayoutChange => (layout) => {
  const folder = folderOf(key);
  if (folder !== null) return changeFolder(folder, { icon })(layout);
  const all = complete(layout, known);
  return { ...all, places: all.places.map((place) => (place.key === key ? { ...place, icon } : place)) };
};

export const pin = (key: ManagedBotPlaceKey): LayoutChange => (layout) => (layout.pins.includes(key) ? layout : { ...layout, pins: [...layout.pins, key] });
export const unpin = (key: ManagedBotPlaceKey): LayoutChange => (layout) => ({ ...layout, pins: layout.pins.filter((other) => other !== key) });

/** Pins have an order of their own. What is not pinned yet is pinned there. */
export const pinBeside = (key: ManagedBotPlaceKey, other: ManagedBotPlaceKey, side: 'before' | 'after'): LayoutChange => (layout) => {
  if (key === other || !layout.pins.includes(other)) return layout;
  const pins = layout.pins.filter((entry) => entry !== key);
  pins.splice(pins.indexOf(other) + (side === 'after' ? 1 : 0), 0, key);
  return { ...layout, pins };
};
export const movePinBy = (shown: Keys, key: ManagedBotPlaceKey, step: -1 | 1): LayoutChange => (layout) => {
  const other = shown[shown.indexOf(key) + step];
  return other === undefined ? layout : pinBeside(key, other, step === -1 ? 'before' : 'after')(layout);
};

/** Changes that are on the screen and not saved yet, oldest first. */
const useUnsaved = create<{ changes: readonly LayoutChange[]; error: string | null }>(() => ({ changes: [], error: null }));
const STALE_TRIES = 5;
let isSaving = false;

async function saveAll(queryClient: QueryClient): Promise<void> {
  const show = async (view: ManagedBotLayoutView) => {
    await queryClient.cancelQueries({ queryKey: MANAGED_BOT_LAYOUT_QUERY_KEY });
    queryClient.setQueryData<ManagedBotLayoutView>(MANAGED_BOT_LAYOUT_QUERY_KEY, view);
  };
  for (let tries = 0, change = useUnsaved.getState().changes[0]; change !== undefined; change = useUnsaved.getState().changes[0]) {
    const view = queryClient.getQueryData<ManagedBotLayoutView>(MANAGED_BOT_LAYOUT_QUERY_KEY);
    if (!view) return useUnsaved.setState({ changes: [] });
    const layout = change(view.layout);
    const answer = layout === view.layout ? null : await postOnce<ManagedBotLayoutView>(LAYOUT, null, { layout, revision: view.revision });
    if (answer?.ok) await show({ layout: answer.value.layout, revision: answer.value.revision });
    else if (answer?.failure.code === 'stale-revision' && ++tries < STALE_TRIES) {
      const { layout: newer, revision } = answer.failure as unknown as ManagedBotLayoutView;
      await show({ layout: newer, revision });
      continue;
    } else if (answer) {
      // What came after it was made on top of it.
      return useUnsaved.setState({ changes: [], error: `This was not saved. ${answer.failure.error}` });
    }
    tries = 0;
    useUnsaved.setState(({ changes }) => ({ changes: changes.slice(1) }));
  }
}

export interface BotLayout {
  readonly layout: ManagedBotLayout;
  /** Null when it cannot be changed, because it is not there. */
  readonly change: ((change: LayoutChange) => void) | null;
  readonly error: string | null;
}

/** The layout of this person, with the changes that are on their way. */
export function useBotLayout(): BotLayout {
  const queryClient = useQueryClient();
  const saved = useQuery({ queryKey: MANAGED_BOT_LAYOUT_QUERY_KEY, queryFn: () => read<ManagedBotLayoutView>(LAYOUT), refetchInterval: 15_000, retry: false, networkMode: 'always' });
  const { changes, error } = useUnsaved();
  if (!Array.isArray(saved.data?.layout?.places)) return { layout: EMPTY_MANAGED_BOT_LAYOUT, change: null, error: null };
  return {
    layout: changes.reduce((layout, change) => change(layout), saved.data.layout),
    error,
    change: (change) => {
      useUnsaved.setState((state) => ({ changes: [...state.changes, change], error: null }));
      if (isSaving) return;
      isSaving = true;
      void saveAll(queryClient).finally(() => { isSaving = false; });
    },
  };
}
