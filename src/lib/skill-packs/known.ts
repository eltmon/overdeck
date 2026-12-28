/**
 * Known skill packs (PAN-5540): which KNOWN_PACKS ids and pack groups exist, which are added,
 * which the dashboard may add with one click, and the CLI command that adds each. The listing also
 * carries every custom pack (a registered id outside KNOWN_PACKS, PAN-6211), marked `known: false`,
 * so agents can find a pack that was added from any git url.
 *
 * `pan skills pack list` prints this listing; `GET /api/skills/packs/available` returns it. The
 * dashboard previews and adds a dashboard-addable known pack through `previewKnownPack` and
 * `addKnownPack`, which call `addPack` (the CLI's registration path) with the known url and ref.
 *
 * Server-reachable: every fs call is async.
 * Nothing here imports `src/lib/skill-overrides/`; callers pass reserved skill ids in.
 */
import { KNOWN_PACKS, notAppliedLabels, type PackAdapterId } from './adapters.js';
import { listPackGroups } from './groups.js';
import { KNOWN_PACK_NOTES, type KnownPackNote } from './known-frontend.js';
import { confirmPackagePack, type PackagePackRef, type PackageProject } from './npm-pack.js';
import { packMetadata } from './pack-metadata.js';
import { addPack, buildsOx, listPacks, PACK_ID_PATTERN, PackSourceError, type PackagePreview, type PackPreview } from './sources.js';

export type NotAddableReason = 'needs-ref' | 'runs-build';

export interface AvailablePack {
  id: string;
  url: string | null;
  ref: string | null;
  adapter: PackAdapterId | null;
  disclosure: string | null;
  /** Pack metadata (PAN-6152): null and [] for a pack outside KNOWN_PACKS. */
  displayName: string | null;
  author: string | null;
  aliases: string[];
  summary: string | null;
  /** True when the id is a KNOWN_PACKS key; false for a custom pack added from any git url (PAN-6211). */
  known: boolean;
  /** The registry's trusted commit when the pack is added, else null (PAN-6211). */
  commit: string | null;
  /** The pack has a registry entry. */
  added: boolean;
  dashboardAddable: boolean;
  /** Null when dashboardAddable. */
  reason: NotAddableReason | null;
  addCommand: string;
  /** Names of the groups that list this id, sorted. */
  groups: string[];
}

export interface AvailableGroup {
  name: string;
  packs: string[];
  source: 'built-in' | 'config';
  /** Members with no registry entry, in group order. */
  missing: string[];
  /** Missing members that are not KNOWN_PACKS ids. */
  unknown: string[];
  /** Some member is missing, and every missing member is a dashboard-addable known pack. */
  dashboardAddable: boolean;
  addCommand: string;
}

export interface AvailablePackListing {
  packs: AvailablePack[];
  groups: AvailableGroup[];
  /** Names people search for that no known pack covers yet, with one sentence each (PAN-7837). */
  notes: KnownPackNote[];
}

/**
 * D-1: why the dashboard cannot add a known pack, or null when it can. A pack without a default url
 * or ref needs the operator to choose one (`needs-ref`, which wins); a pack whose add runs a build
 * (gstack's runtime, sageox's `go build`) is `runs-build`. An unknown id is `needs-ref`.
 */
export function notAddableReason(id: string): NotAddableReason | null {
  const known = KNOWN_PACKS[id];
  if (!known?.url || !known.ref) return 'needs-ref';
  if (known.adapter === 'gstack-runtime' || buildsOx(id)) return 'runs-build';
  return null;
}

/** `pan skills pack add <id>` when the known pack has a default ref, else `pan skills pack add <id> --ref <ref>`. */
export function packAddCommand(id: string): string {
  if (KNOWN_PACKS[id]?.adapter === 'npm-packages') return `pan skills pack add ${id} --project <key>`;
  return KNOWN_PACKS[id]?.ref ? `pan skills pack add ${id}` : `pan skills pack add ${id} --ref <ref>`;
}

/**
 * Every known pack (sorted by id), then every registered custom pack (sorted by id), and every pack
 * group (in listPackGroups order), with what is added. A custom pack is always added; the dashboard
 * cannot add it, and its add command repeats the registry url and ref.
 */
export async function listAvailablePacks(): Promise<AvailablePackListing> {
  const [registered, packGroups] = await Promise.all([listPacks(), listPackGroups()]);
  const byId = new Map(registered.map((entry) => [entry.id, entry]));
  const groupNamesFor = (id: string): string[] =>
    packGroups
      .filter((group) => group.packs.includes(id))
      .map((group) => group.name)
      .sort((a, b) => a.localeCompare(b));

  const knownPacks = Object.keys(KNOWN_PACKS)
    .sort((a, b) => a.localeCompare(b))
    .map((id): AvailablePack => {
      const known = KNOWN_PACKS[id]!;
      const reason = notAddableReason(id);
      return {
        id,
        url: known.url ?? null,
        ref: known.ref ?? null,
        adapter: known.adapter ?? null,
        disclosure: known.disclosure ?? null,
        ...packMetadata(id),
        known: true,
        commit: byId.get(id)?.commit ?? null,
        added: byId.has(id),
        dashboardAddable: reason === null,
        reason,
        addCommand: packAddCommand(id),
        groups: groupNamesFor(id),
      };
    });

  // listPacks sorts by id, so the custom packs keep that order.
  const customPacks = registered
    .filter((entry) => !Object.prototype.hasOwnProperty.call(KNOWN_PACKS, entry.id))
    .map(
      (entry): AvailablePack => ({
        id: entry.id,
        url: entry.url,
        ref: entry.ref,
        adapter: entry.adapter ?? null,
        disclosure: null,
        ...packMetadata(entry.id),
        known: false,
        commit: entry.commit,
        added: true,
        dashboardAddable: false,
        reason: 'needs-ref',
        addCommand:
          entry.adapter === 'npm-packages'
            ? `pan skills pack add ${entry.url} --project <key>`
            : `pan skills pack add ${entry.id} ${entry.url} --ref ${entry.ref}`,
        groups: groupNamesFor(entry.id),
      }),
    );
  const packs = [...knownPacks, ...customPacks];

  const groups = packGroups.map((group): AvailableGroup => {
    const missing = group.packs.filter((id) => !byId.has(id));
    const unknown = missing.filter((id) => !KNOWN_PACKS[id]);
    return {
      name: group.name,
      packs: [...group.packs],
      source: group.source,
      missing,
      unknown,
      dashboardAddable:
        missing.length > 0 && unknown.length === 0 && missing.every((id) => notAddableReason(id) === null),
      addCommand: `pan skills pack add --group ${group.name}`,
    };
  });

  return { packs, groups, notes: KNOWN_PACK_NOTES.map((note) => ({ names: [...note.names], text: note.text })) };
}

/** Text lines for `pan skills pack list`, no ANSI color: the known packs not added, the groups, then the notes. */
export function formatAvailablePackLines(listing: AvailablePackListing): string[] {
  const lines: string[] = [];
  const notAdded = listing.packs.filter((pack) => !pack.added);
  if (notAdded.length > 0) {
    const width = Math.max(...notAdded.map((pack) => pack.id.length));
    lines.push(`Known packs not added (${notAdded.length})`);
    for (const pack of notAdded) lines.push(`${pack.id.padEnd(width)}  ${pack.addCommand}`);
  }
  if (listing.groups.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('Groups');
    for (const group of listing.groups) {
      lines.push(`${group.name}  ${group.packs.join(', ')}  (${group.source})`);
      if (group.missing.length > 0) lines.push(`  not added: ${group.missing.join(', ')}; run ${group.addCommand}`);
      if (group.unknown.length > 0) {
        lines.push(`  not known packs: ${group.unknown.join(', ')}; add each with pan skills pack add <id> <url> --ref <ref>`);
      }
    }
  }
  if (listing.notes.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('No pack yet');
    for (const note of listing.notes) lines.push(`${note.names.join(', ')}  ${note.text}`);
  }
  return lines;
}

export type KnownPackErrorCode =
  | 'bad-request'
  | 'unknown-pack'
  | 'not-addable'
  | 'busy'
  | 'commit-changed'
  // PAN-7837: npm package packs are confirmed per project, by a person.
  | 'project-needed'
  | 'unknown-project'
  | 'person-needed';

export class KnownPackError extends Error {
  constructor(
    readonly code: KnownPackErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'KnownPackError';
  }
}

/** NFR-2: the url and ref a pack add uses; explicit values win over the known-pack defaults. */
export function knownPackSource(id: string, explicit: { url?: string; ref?: string } = {}): { url: string; ref: string } {
  const known = KNOWN_PACKS[id];
  const url = explicit.url ?? known?.url;
  const ref = explicit.ref ?? known?.ref;
  if (!url) throw new KnownPackError('bad-request', `pack ${id} has no default url; pass one: pan skills pack add ${id} <url> --ref <ref>`);
  if (!ref) throw new KnownPackError('bad-request', `pack ${id} has no default ref; pass --ref <tag-or-branch>`);
  return { url, ref };
}

// D-11: one git operation per pack id in this process. A second preview shares the running preview;
// any overlap that involves an add is refused with `busy`.
const inFlight = new Map<string, { kind: 'preview' | 'add'; promise: Promise<PackPreview> }>();

function runExclusive(id: string, kind: 'preview' | 'add', run: () => Promise<PackPreview>): Promise<PackPreview> {
  const current = inFlight.get(id);
  if (current?.kind === 'preview' && kind === 'preview') return current.promise;
  if (current) {
    return Promise.reject(new KnownPackError('busy', `pack ${id} is already being fetched or added; try again when it finishes`));
  }
  const promise = run().finally(() => inFlight.delete(id));
  inFlight.set(id, { kind, promise });
  return promise;
}

function requireDashboardAddable(id: string): { url: string; ref: string } {
  if (!PACK_ID_PATTERN.test(id) || !KNOWN_PACKS[id]) throw new KnownPackError('unknown-pack', `unknown pack: ${id}`);
  const reason = notAddableReason(id);
  if (reason) {
    throw new KnownPackError('not-addable', `pack ${id} cannot be added from the dashboard (${reason}); run ${packAddCommand(id)}`);
  }
  return knownPackSource(id);
}

/** FR-4: fetch and extract a dashboard-addable known pack; never writes the registry. Throws PackSourceError('exists') when registered. */
export async function previewKnownPack(id: string, reservedIds: readonly string[]): Promise<PackPreview> {
  const { url, ref } = requireDashboardAddable(id);
  return runExclusive(id, 'preview', async () => (await addPack({ id, url, ref, reservedIds }, async () => false)).preview);
}

/** FR-5 / D-2: register a dashboard-addable known pack only when its ref still resolves to the previewed commit. */
export async function addKnownPack(id: string, expectedCommit: string, reservedIds: readonly string[]): Promise<PackPreview> {
  const { url, ref } = requireDashboardAddable(id);
  return runExclusive(id, 'add', async () => {
    const result = await addPack({ id, url, ref, reservedIds }, async (preview) => preview.commit === expectedCommit);
    if (!result.written) {
      throw new KnownPackError(
        'commit-changed',
        `pack ${id} now resolves ${ref} to ${result.preview.commit.slice(0, 7)}, not the previewed ${expectedCommit.slice(0, 7)}; preview again`,
      );
    }
    return result.preview;
  });
}

const alreadyConfirmed = (id: string, project: string) =>
  new PackSourceError('exists', `the installed text of ${id} is already confirmed for ${project}`);

/** Preview the npm package pack for a project (PAN-7837); confirms nothing. Throws PackSourceError('exists') when confirmed. */
export async function previewPackagePack(ref: PackagePackRef, project: PackageProject): Promise<PackPreview> {
  const { preview, upToDate } = await confirmPackagePack(ref, project, async () => false);
  if (upToDate) throw alreadyConfirmed(ref.id, project.key);
  return preview;
}

/** Confirm an npm package pack for a project only when the installed text is still the previewed one (PAN-7837). */
export async function addPackagePack(ref: PackagePackRef, project: PackageProject, expectedHash: string): Promise<PackPreview> {
  return runExclusive(ref.id, 'add', async () => {
    const { preview, upToDate, written } = await confirmPackagePack(ref, project, async (shown) => shown.commit === expectedHash);
    if (upToDate) throw alreadyConfirmed(ref.id, project.key);
    if (!written) throw new KnownPackError('commit-changed', `the installed text of ${ref.id} is not the previewed one; preview again`);
    return preview;
  });
}

/** The harnesses whose launches load skill packs, as every pack preview states them (PAN-7837). */
export const PACK_HARNESSES: readonly string[] = ['Claude Code', 'Codex'];

/** The preview the dashboard's add dialog shows (D-14): the rows `pan skills pack add` prints. */
export interface PackPreviewDto {
  id: string;
  url: string;
  ref: string;
  commit: string;
  adapter: PackAdapterId;
  pluginRoot: string | null;
  /** Who made the skills; null when the known pack names nobody. */
  author: string | null;
  license: string | null;
  /** Harnesses that load packs; every other harness loads none. */
  harnesses: string[];
  skills: Array<{ name: string; description: string; optIn: boolean }>;
  excluded: Array<{ name: string; reason: string }>;
  notApplied: string[];
  executables: string[];
  mcpServers: Array<{ name: string; url: string }>;
  disclosure: string | null;
  /** Only for an npm package pack (PAN-7837). */
  packages?: PackagePreview;
  /** Only for an npm package pack of which the project confirmed other text before. */
  diff?: { added: string[]; removed: string[]; changed: string[] };
}

export function serializePackPreview(preview: PackPreview): PackPreviewDto {
  const { manifest } = preview;
  return {
    id: preview.id,
    url: preview.url,
    ref: preview.ref,
    commit: preview.commit,
    adapter: preview.adapter,
    pluginRoot: preview.pluginRoot ?? null,
    author: KNOWN_PACKS[preview.id]?.author ?? null,
    license: manifest.license,
    harnesses: [...PACK_HARNESSES],
    skills: manifest.skills.map((skill) => ({ name: skill.name, description: skill.description, optIn: skill.optIn })),
    excluded: manifest.excluded ? manifest.excluded.map((entry) => ({ name: entry.name, reason: entry.reason })) : [],
    notApplied: notAppliedLabels(manifest.capabilities),
    executables: [...manifest.capabilities.executables],
    mcpServers: Object.entries(manifest.mcpServers ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, server]) => ({ name, url: server.url })),
    disclosure: KNOWN_PACKS[preview.id]?.disclosure ?? null,
    ...(preview.packages ? { packages: preview.packages } : {}),
    ...(preview.packages && preview.diff
      ? { diff: { added: preview.diff.added, removed: preview.diff.removed, changed: preview.diff.changed } }
      : {}),
  };
}
