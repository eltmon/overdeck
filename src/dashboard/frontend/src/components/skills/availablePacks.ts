/**
 * Known skill packs not yet added (PAN-5540): the frontend mirror of
 * `src/lib/skill-packs/known.ts`, the query that reads
 * `GET /api/skills/packs/available`, and the preview/add requests the add
 * dialog sends. The Skills page and the new-conversation skills field share
 * the query key, so an add refreshes both.
 */
import { useQuery } from '@tanstack/react-query';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';

export type NotAddableReason = 'needs-ref' | 'runs-build';

export interface AvailablePack {
  id: string;
  url: string | null;
  ref: string | null;
  adapter: string | null;
  disclosure: string | null;
  /** Pack metadata (PAN-6152); undefined is treated as null. */
  displayName?: string | null;
  author?: string | null;
  aliases?: string[];
  summary?: string | null;
  /** Only with `?q=` (PAN-6152 D-5): the matching `pack/skill` ids. */
  skills?: string[];
  /** PAN-6211: false for a custom pack (added from any git url); undefined is treated as true. */
  known?: boolean;
  /** PAN-6211: the trusted commit when added. */
  commit?: string | null;
  added: boolean;
  dashboardAddable: boolean;
  reason: NotAddableReason | null;
  addCommand: string;
  groups: string[];
}

export interface AvailableGroup {
  name: string;
  packs: string[];
  source: 'built-in' | 'config';
  missing: string[];
  unknown: string[];
  dashboardAddable: boolean;
  addCommand: string;
}

/** A tool with no pack yet (PAN-7837): the names people search for and the sentence to show. */
export interface PackNote {
  names: string[];
  text: string;
}

export interface AvailablePackListing {
  packs: AvailablePack[];
  groups: AvailableGroup[];
  notes: PackNote[];
}

export const AVAILABLE_PACKS_QUERY_KEY = ['skill-packs-available'] as const;

export async function fetchAvailablePacks(): Promise<AvailablePackListing> {
  const res = await fetch('/api/skills/packs/available');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as Partial<AvailablePackListing> | null;
  // Tolerate any body (tests stub fetch globally): missing arrays mean nothing to show.
  return {
    packs: Array.isArray(body?.packs) ? body.packs : [],
    groups: Array.isArray(body?.groups) ? body.groups : [],
    notes: Array.isArray(body?.notes) ? body.notes : [],
  };
}

export function useAvailablePacks() {
  return useQuery({ queryKey: AVAILABLE_PACKS_QUERY_KEY, queryFn: fetchAvailablePacks, retry: false, staleTime: 60_000 });
}

/** `4 packs not added` when every member is missing, else `2 of 4 packs not added`. */
export function missingLabel(group: AvailableGroup): string {
  const n = group.missing.length;
  if (n < group.packs.length) return `${n} of ${group.packs.length} packs not added`;
  return `${n} ${n === 1 ? 'pack' : 'packs'} not added`;
}

/** D-6: the sentence for group members that are not known packs. */
export function unknownMembersNote(unknown: readonly string[]): string {
  const ids = unknown.join(', ');
  return `${ids} ${unknown.length === 1 ? 'is not a known pack' : 'are not known packs'}; add ${unknown.length === 1 ? 'it' : 'each'} with pan skills pack add <id> <url> --ref <ref>`;
}

/** PAN-7837: whether the API key of a pack's server is saved; the key itself never leaves the server. */
export interface PackApiKeyState {
  label: string;
  getKeyUrl: string;
  saved: boolean;
}

/** The preview a pack add shows before the trust step (mirror of `PackPreviewDto` in known.ts). */
export interface PackPreviewDto {
  id: string;
  url: string;
  ref: string;
  commit: string;
  adapter: string;
  pluginRoot: string | null;
  author: string | null;
  license: string | null;
  /** Harnesses that load packs. */
  harnesses: string[];
  skills: Array<{ name: string; description: string; optIn: boolean }>;
  excluded: Array<{ name: string; reason: string }>;
  notApplied: string[];
  executables: string[];
  mcpServers: Array<{ name: string; url: string }>;
  disclosure: string | null;
  /** Only for a pack whose server needs an API key (PAN-7837). */
  apiKey?: PackApiKeyState;
  /** Only for a pack of npm packages (PAN-7837): what the project has installed. */
  packages?: {
    project: string;
    loaded: Array<NpmPackage & { skills: string[] }>;
    broughtAlong: NpmPackage[];
    withoutSkills: NpmPackage[];
    refused: Array<{ name: string; reason: string }>;
  };
  /** Only for a pack of npm packages of which the project confirmed other text before. */
  diff?: { added: string[]; removed: string[]; changed: string[] };
}

export interface NpmPackage {
  name: string;
  version: string | null;
  license: string | null;
}

/** One package of `GET /api/skills/packages` (mirror of `PackageStatusRow` in npm-pack.ts). */
export interface ProjectPackage extends NpmPackage {
  skills: string[];
  /** What preview and add take as `id`. */
  packId: string;
  added: boolean;
  state: 'confirmed' | 'changed' | 'new';
}

export interface ProjectPackages {
  packages: ProjectPackage[];
  broughtAlong: NpmPackage[];
  refused: Array<{ name: string; reason: string }>;
}

export const PROJECT_PACKAGES_QUERY_KEY = ['skill-packages'] as const;

export async function fetchProjectPackages(projectKey: string): Promise<ProjectPackages> {
  const res = await fetch(`/api/skills/packages?project=${encodeURIComponent(projectKey)}`);
  const body = (await res.json().catch(() => ({}))) as Partial<ProjectPackages> & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return { packages: body.packages ?? [], broughtAlong: body.broughtAlong ?? [], refused: body.refused ?? [] };
}

/** Query keys an add invalidates: the Skills page, this listing, a project's npm packages, and the new-conversation skills field. */
export const PACK_ADD_INVALIDATES = [['skill-overrides'], AVAILABLE_PACKS_QUERY_KEY, PROJECT_PACKAGES_QUERY_KEY, ['new-conversation-skills']] as const;

export interface PackRequestResult<T> {
  ok: boolean;
  status: number;
  /** The route's error code (`exists`, `commit-changed`, `busy`, …) when not ok. */
  code: string | null;
  error: string | null;
  body: T | null;
}

async function sendPackRequest<T>(method: 'POST' | 'PUT', path: string, payload: unknown): Promise<PackRequestResult<T>> {
  const res = await fetch(path, {
    method,
    headers: await dashboardMutationJsonHeaders(path),
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => null)) as (T & { error?: unknown; code?: unknown }) | null;
  if (res.ok) return { ok: true, status: res.status, code: null, error: null, body };
  return {
    ok: false,
    status: res.status,
    code: typeof body?.code === 'string' ? body.code : null,
    error: typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`,
    body: null,
  };
}

/** Fetch and extract a known pack and return its preview; registers nothing. `project` counts only for npm packages. */
export function previewPack(id: string, project?: string): Promise<PackRequestResult<{ preview: PackPreviewDto }>> {
  return sendPackRequest('POST', '/api/skills/packs/preview', { id, ...(project ? { project } : {}) });
}

/** Register a known pack when its ref still resolves to the previewed commit. */
export function addPack(id: string, commit: string, project?: string): Promise<PackRequestResult<{ added: true; preview: PackPreviewDto }>> {
  return sendPackRequest('POST', '/api/skills/packs', { id, commit, ...(project ? { project } : {}) });
}

/** Save, replace or (with '') delete the API key of a pack's server (PAN-7837). */
export function savePackKey(id: string, key: string): Promise<PackRequestResult<{ id: string; apiKey: PackApiKeyState }>> {
  return sendPackRequest('PUT', '/api/skills/packs/key', { id, key });
}
