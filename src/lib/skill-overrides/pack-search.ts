/**
 * Pack search for agents (PAN-6152 D-5, D-6): filter the pack listing (known packs and added custom
 * packs, PAN-6211) by a query and join each returned pack's skill ids from the pack catalog.
 *
 * Pure. It lives here, not in `skill-packs/known.ts`, because `skill-packs/` may not import
 * `skill-overrides/` (the catalog type). `GET /api/skills/packs/available?q=` calls it.
 *
 * - A pack is returned when its metadata matches (id, display name, author or alias); then `skills`
 *   holds every skill id in its cached manifest, opt-in included.
 * - Otherwise it is returned when a cached skill's name or description contains the needle; then
 *   `skills` holds only those.
 * - A not-added or uncached pack has no manifest, so it is returned only on a metadata match, with
 *   `skills: []`.
 * - A group is returned when its name contains the needle or any member pack was returned.
 * - A note ("no pack yet") is returned when one of its names contains the needle, as an alias would.
 */
import { packMetadataMatches, packSearchNeedle } from '@overdeck/contracts';
import type { AvailablePack, AvailablePackListing } from '../skill-packs/known.js';
import type { PackCatalogEntry } from './catalog.js';

export type SearchedAvailablePack = AvailablePack & { skills: string[] };

export interface SearchedAvailablePackListing extends AvailablePackListing {
  packs: SearchedAvailablePack[];
}

export function searchAvailablePacks(
  listing: AvailablePackListing,
  catalog: readonly PackCatalogEntry[],
  rawQuery: string,
): SearchedAvailablePackListing {
  const needle = packSearchNeedle(rawQuery);
  const manifests = new Map(catalog.flatMap((entry) => (entry.manifest ? [[entry.id, entry.manifest] as const] : [])));

  const packs: SearchedAvailablePack[] = [];
  for (const pack of listing.packs) {
    const manifest = pack.added ? manifests.get(pack.id) : undefined;
    const skills = manifest?.skills ?? [];
    const ids = (selected: typeof skills) =>
      selected.map((skill) => `${pack.id}/${skill.name}`).sort((a, b) => a.localeCompare(b));
    if (needle && packMetadataMatches(pack, needle)) {
      packs.push({ ...pack, skills: ids(skills) });
      continue;
    }
    if (!needle) continue;
    const matched = skills.filter(
      (skill) => skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle),
    );
    if (matched.length > 0) packs.push({ ...pack, skills: ids(matched) });
  }

  const returned = new Set(packs.map((pack) => pack.id));
  const groups = listing.groups.filter(
    (group) => (needle && group.name.toLowerCase().includes(needle)) || group.packs.some((id) => returned.has(id)),
  );
  const notes = listing.notes.filter((note) => packMetadataMatches({ id: '', aliases: note.names }, needle));
  return { packs, groups, notes };
}
