/**
 * Path matching for architecture maps (PAN-6658 FR-4, FR-5, FR-10).
 *
 * - `globToRegExp` is this feature's own glob matcher (D-5): `**`, `*`, `?`
 *   and `{a,b}`; a leading `**` segment also matches zero directories and a
 *   trailing `/**` also matches the directory itself. `xbrief/dag.ts` `compileGlob` is
 *   deliberately not reused.
 * - `splitWorkspacePath` turns a workspace-relative `files_scope` entry into
 *   (repo key, repo-relative path) by the D-6 rule.
 * - `assignChanges` puts each change in every box that covers it (D-8),
 *   computes each box's headline state and counts (D-10) and sorts (D-18).
 *   A glob path is matched by its static prefix (D-7).
 *
 * Pure functions only: no I/O.
 */
import { IMPACT_STATE_ORDER } from '@overdeck/contracts';
import type { ArchMap, ImpactBox, ImpactChange, ImpactState } from '@overdeck/contracts';

/** What every source module (source-plan, source-issue, source-history) returns. */
export interface SourceResult {
  changes: ImpactChange[];
  warnings: string[];
}

/** One repo of a project, for splitting workspace-relative paths. */
export interface ProjectRepoRef {
  key: string;
  /** Path relative to the project root; '.' for a single repo. */
  path: string;
}

export interface CompiledArchMap {
  /** `byRepo` key '' holds path sets that name no repo (they match every repo). */
  boxes: Array<{ id: string; label: string; byRepo: Map<string, RegExp[]> }>;
}

const GLOB_CHARS = /[*?{]/;
const GLOB_PROBE = '__glob_probe__';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `**`, `*`, `?` and literals, for one `{a,b}` alternative. */
function translateSimple(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '*' && text[i + 1] === '*') {
      out += '.*';
      i++;
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(ch);
    }
  }
  return out;
}

export function globToRegExp(glob: string): RegExp {
  let out = '';
  let i = 0;
  if (glob.startsWith('**/')) {
    out += '(?:.*/)?';
    i = 3;
  }
  while (i < glob.length) {
    if (glob.startsWith('/**/', i)) {
      out += '/(?:.*/)?';
      i += 4;
    } else if (glob.startsWith('/**', i) && i + 3 === glob.length) {
      out += '(?:/.*)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      out += '[^/]*';
      i += 1;
    } else if (glob[i] === '?') {
      out += '[^/]';
      i += 1;
    } else if (glob[i] === '{') {
      const close = glob.indexOf('}', i + 1);
      if (close === -1) {
        out += '\\{';
        i += 1;
      } else {
        const alternatives = glob.slice(i + 1, close).split(',').map(translateSimple);
        out += `(?:${alternatives.join('|')})`;
        i = close + 1;
      }
    } else {
      out += escapeRegExp(glob[i]);
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
}

export function hasGlobChars(path: string): boolean {
  return GLOB_CHARS.test(path);
}

/** The path segments of a glob before the first segment holding `*`, `?` or `{`. */
export function staticPrefix(glob: string): string {
  const segments = glob.split('/');
  const firstGlob = segments.findIndex((segment) => hasGlobChars(segment));
  return (firstGlob === -1 ? segments : segments.slice(0, firstGlob)).join('/');
}

function trimSlashes(path: string): string {
  return path.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

/**
 * D-6: with one repo the whole path belongs to it; otherwise the repo whose
 * key or configured path equals the path's leading segments, longest first.
 * Null when no repo matches, or the entry names a repo root with nothing after it.
 */
export function splitWorkspacePath(path: string, repos: readonly ProjectRepoRef[]): { repo: string; path: string } | null {
  const clean = trimSlashes(path);
  if (repos.length === 1) return clean ? { repo: repos[0].key, path: clean } : null;
  const candidates: Array<{ repo: string; prefix: string }> = [];
  for (const repo of repos) {
    for (const raw of [repo.key, repo.path]) {
      const prefix = trimSlashes(raw);
      if (prefix && prefix !== '.') candidates.push({ repo: repo.key, prefix });
    }
  }
  candidates.sort((a, b) => b.prefix.length - a.prefix.length);
  for (const { repo, prefix } of candidates) {
    if (clean.startsWith(`${prefix}/`)) {
      const rest = clean.slice(prefix.length + 1);
      if (rest) return { repo, path: rest };
    }
  }
  return null;
}

export function compileArchMap(map: ArchMap): CompiledArchMap {
  return {
    boxes: map.boxes.map((box) => {
      const byRepo = new Map<string, RegExp[]>();
      for (const set of box.paths) {
        const key = set.repo ?? '';
        const list = byRepo.get(key) ?? [];
        list.push(...set.globs.map(globToRegExp));
        byRepo.set(key, list);
      }
      return { id: box.id, label: box.label, byRepo };
    }),
  };
}

/** Ids of every box that covers (repo, path). A glob path is tested by its static prefix (D-7). */
export function boxesForPath(compiled: CompiledArchMap, repo: string, path: string): string[] {
  let probe = path;
  if (hasGlobChars(path)) {
    const prefix = staticPrefix(path);
    if (!prefix) return [];
    probe = `${prefix}/${GLOB_PROBE}`;
  }
  const ids: string[] = [];
  for (const box of compiled.boxes) {
    const regexes = [...(box.byRepo.get(repo) ?? []), ...(box.byRepo.get('') ?? [])];
    if (regexes.some((re) => re.test(probe))) ids.push(box.id);
  }
  return ids;
}

function rank(state: ImpactState): number {
  return IMPACT_STATE_ORDER.indexOf(state);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** D-18: state precedence, then repo, then path; `Array.prototype.sort` is stable, so source order breaks ties. */
function compareChanges(a: ImpactChange, b: ImpactChange): number {
  return rank(a.state) - rank(b.state) || compareText(a.repo, b.repo) || compareText(a.path, b.path);
}

export function assignChanges(map: ArchMap, changes: readonly ImpactChange[]): { boxes: ImpactBox[]; unmapped: ImpactChange[] } {
  const compiled = compileArchMap(map);
  const byBox = new Map<string, ImpactChange[]>();
  const unmapped: ImpactChange[] = [];
  for (const change of changes) {
    const ids = boxesForPath(compiled, change.repo, change.path);
    if (ids.length === 0) {
      unmapped.push(change);
      continue;
    }
    for (const id of ids) {
      const list = byBox.get(id) ?? [];
      list.push(change);
      byBox.set(id, list);
    }
  }

  const boxes: ImpactBox[] = [];
  for (const box of compiled.boxes) {
    const boxChanges = byBox.get(box.id);
    if (!boxChanges) continue;
    const distinct: Record<ImpactState, Set<string>> = { made: new Set(), in_progress: new Set(), proposed: new Set() };
    for (const change of boxChanges) distinct[change.state].add(`${change.repo}\u0000${change.path}`);
    const state = IMPACT_STATE_ORDER.find((s) => distinct[s].size > 0) ?? 'proposed';
    boxes.push({
      boxId: box.id,
      label: box.label,
      state,
      counts: { made: distinct.made.size, in_progress: distinct.in_progress.size, proposed: distinct.proposed.size },
      changes: [...boxChanges].sort(compareChanges),
    });
  }
  boxes.sort((a, b) => rank(a.state) - rank(b.state) || compareText(a.label, b.label));
  unmapped.sort(compareChanges);
  return { boxes, unmapped };
}
