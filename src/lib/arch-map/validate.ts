/**
 * Validation for architecture map files (PAN-6658 FR-2, rules V1–V8).
 *
 * `validateArchMap` collects every problem, one string per problem, each
 * prefixed with its JSON location (`boxes[3].paths[0].repo: …`). It checks
 * only the keys it knows and ignores the rest (D-20), so a later version can
 * add fields. On success it returns a fresh copy that holds only the known
 * keys, with `repo` filled in when the context lists a single repo (V7).
 *
 * V9 (file size, JSON syntax) is the store's job; see `store.ts`.
 */
import type { ArchMap, ArchMapBox, ArchMapBoxKind, ArchMapEdge, ArchMapGroup, ArchMapPathSet } from '@overdeck/contracts';

export interface ArchMapContext {
  /** The project's repo keys. Empty when there is no project (repos are then not checked). */
  repoKeys: string[];
}

export type ArchMapValidation = { ok: true; map: ArchMap } | { ok: false; errors: string[] };

export const ARCH_MAP_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ARCH_MAP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ARCH_MAP_BOX_KINDS: readonly ArchMapBoxKind[] = ['service', 'package', 'module', 'library', 'external', 'other'];

const MAX_TITLE = 200;
const MAX_LABEL = 120;
const MAX_BOXES = 500;
const MAX_EDGES = 2000;
const MAX_PATH_SETS = 20;
const MAX_GLOBS = 200;
const MAX_GLOB_LENGTH = 256;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

/** One reason a glob is rejected (V6), or null when it is acceptable. */
function globProblem(glob: unknown): string | null {
  if (typeof glob !== 'string' || glob.length === 0 || glob.length > MAX_GLOB_LENGTH) {
    return `must be a string of 1-${MAX_GLOB_LENGTH} characters`;
  }
  if (glob.startsWith('/')) return 'must be relative to the repo (no leading "/")';
  if (glob.includes('\\')) return 'must use "/" separators (no "\\")';
  if (glob.split('/').includes('..')) return 'must not contain a ".." segment';
  return null;
}

export function validateArchMap(raw: unknown, ctx: ArchMapContext): ArchMapValidation {
  if (!isObject(raw)) return { ok: false, errors: ['(root): must be a JSON object'] };
  const errors: string[] = [];

  // V1
  if (raw.version !== 1) {
    errors.push(`version: must be 1 (got ${raw.version === undefined ? 'nothing' : JSON.stringify(raw.version)})`);
  }

  // V2
  if (typeof raw.name !== 'string' || !ARCH_MAP_NAME_PATTERN.test(raw.name)) {
    errors.push('name: must match ^[a-z0-9][a-z0-9-]{0,63}$');
  }
  if (!isNonEmptyString(raw.title, MAX_TITLE)) errors.push(`title: must be a non-empty string of at most ${MAX_TITLE} characters`);
  if (raw.description !== undefined && typeof raw.description !== 'string') errors.push('description: must be a string');

  // V4 (groups first, so boxes can check their group)
  const groups: ArchMapGroup[] = [];
  const groupIds = new Set<string>();
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups)) {
      errors.push('groups: must be an array');
    } else {
      raw.groups.forEach((group, i) => {
        const at = `groups[${i}]`;
        if (!isObject(group)) {
          errors.push(`${at}: must be an object`);
          return;
        }
        let valid = true;
        if (typeof group.id !== 'string' || !ARCH_MAP_ID_PATTERN.test(group.id)) {
          errors.push(`${at}.id: must match ^[a-z0-9][a-z0-9._-]{0,63}$`);
          valid = false;
        } else if (groupIds.has(group.id)) {
          errors.push(`${at}.id: duplicate group id "${group.id}"`);
          valid = false;
        }
        if (typeof group.id === 'string') groupIds.add(group.id);
        if (!isNonEmptyString(group.label, MAX_LABEL)) {
          errors.push(`${at}.label: must be a non-empty string of at most ${MAX_LABEL} characters`);
          valid = false;
        }
        if (valid) groups.push({ id: group.id as string, label: group.label as string });
      });
    }
  }

  // V3, V5, V6, V7
  const boxes: ArchMapBox[] = [];
  const boxIds = new Set<string>();
  if (!Array.isArray(raw.boxes) || raw.boxes.length === 0 || raw.boxes.length > MAX_BOXES) {
    errors.push(`boxes: must be an array of 1-${MAX_BOXES} boxes`);
  }
  const rawBoxes = Array.isArray(raw.boxes) ? raw.boxes : [];
  rawBoxes.forEach((box, i) => {
    const at = `boxes[${i}]`;
    if (!isObject(box)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    const before = errors.length;
    if (typeof box.id !== 'string' || !ARCH_MAP_ID_PATTERN.test(box.id)) {
      errors.push(`${at}.id: must match ^[a-z0-9][a-z0-9._-]{0,63}$`);
    } else if (boxIds.has(box.id)) {
      errors.push(`${at}.id: duplicate box id "${box.id}"`);
    }
    if (typeof box.id === 'string') boxIds.add(box.id);
    if (!isNonEmptyString(box.label, MAX_LABEL)) {
      errors.push(`${at}.label: must be a non-empty string of at most ${MAX_LABEL} characters`);
    }
    if (box.group !== undefined && (typeof box.group !== 'string' || !groupIds.has(box.group))) {
      errors.push(`${at}.group: names no group (${JSON.stringify(box.group)})`);
    }
    if (box.kind !== undefined && !ARCH_MAP_BOX_KINDS.includes(box.kind as ArchMapBoxKind)) {
      errors.push(`${at}.kind: must be one of ${ARCH_MAP_BOX_KINDS.join(', ')}`);
    }
    if (box.description !== undefined && typeof box.description !== 'string') {
      errors.push(`${at}.description: must be a string`);
    }
    const paths = validatePathSets(box.paths, `${at}.paths`, ctx, errors);
    if (errors.length !== before) return;
    const clean: ArchMapBox = { id: box.id as string, label: box.label as string, paths };
    if (box.group !== undefined) clean.group = box.group as string;
    if (box.kind !== undefined) clean.kind = box.kind as ArchMapBoxKind;
    if (box.description !== undefined) clean.description = box.description as string;
    boxes.push(clean);
  });

  // V8
  const edges: ArchMapEdge[] = [];
  if (raw.edges !== undefined) {
    if (!Array.isArray(raw.edges) || raw.edges.length > MAX_EDGES) {
      errors.push(`edges: must be an array of at most ${MAX_EDGES} edges`);
    }
    const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
    rawEdges.forEach((edge, i) => {
      const at = `edges[${i}]`;
      if (!isObject(edge)) {
        errors.push(`${at}: must be an object`);
        return;
      }
      const before = errors.length;
      for (const end of ['from', 'to'] as const) {
        if (typeof edge[end] !== 'string' || !boxIds.has(edge[end])) {
          errors.push(`${at}.${end}: names no box (${JSON.stringify(edge[end])})`);
        }
      }
      if (edge.label !== undefined && (typeof edge.label !== 'string' || edge.label.length > MAX_LABEL)) {
        errors.push(`${at}.label: must be a string of at most ${MAX_LABEL} characters`);
      }
      if (errors.length !== before) return;
      const clean: ArchMapEdge = { from: edge.from as string, to: edge.to as string };
      if (edge.label !== undefined) clean.label = edge.label as string;
      edges.push(clean);
    });
  }

  if (errors.length > 0) return { ok: false, errors };

  const map: ArchMap = { version: 1, name: raw.name as string, title: raw.title as string, boxes };
  if (raw.description !== undefined) map.description = raw.description as string;
  if (raw.groups !== undefined) map.groups = groups;
  if (raw.edges !== undefined) map.edges = edges;
  return { ok: true, map };
}

/** V6 and V7 for one box's `paths`; pushes errors and returns the clean path sets. */
function validatePathSets(raw: unknown, at: string, ctx: ArchMapContext, errors: string[]): ArchMapPathSet[] {
  if (!Array.isArray(raw) || raw.length > MAX_PATH_SETS) {
    errors.push(`${at}: must be an array of at most ${MAX_PATH_SETS} path sets`);
    return [];
  }
  const out: ArchMapPathSet[] = [];
  raw.forEach((set, j) => {
    const setAt = `${at}[${j}]`;
    if (!isObject(set)) {
      errors.push(`${setAt}: must be an object`);
      return;
    }
    const repo = repoFor(set.repo, `${setAt}.repo`, ctx, errors);
    if (!Array.isArray(set.globs) || set.globs.length === 0 || set.globs.length > MAX_GLOBS) {
      errors.push(`${setAt}.globs: must be an array of 1-${MAX_GLOBS} globs`);
      return;
    }
    set.globs.forEach((glob, k) => {
      const problem = globProblem(glob);
      if (problem) errors.push(`${setAt}.globs[${k}]: ${problem}`);
    });
    const clean: ArchMapPathSet = { globs: [...(set.globs as string[])] };
    if (repo !== undefined) clean.repo = repo;
    out.push(clean);
  });
  return out;
}

/** V7: the repo key a path set resolves to, or undefined when it is omitted and unchecked. */
function repoFor(raw: unknown, at: string, ctx: ArchMapContext, errors: string[]): string | undefined {
  const keys = ctx.repoKeys;
  if (raw === undefined) {
    if (keys.length === 1) return keys[0];
    if (keys.length > 1) errors.push(`${at}: required in a project with several repos (one of ${keys.join(', ')})`);
    return undefined;
  }
  if (typeof raw !== 'string' || raw.length === 0) {
    errors.push(`${at}: must be a non-empty string`);
    return undefined;
  }
  if (keys.length > 0 && !keys.includes(raw)) {
    errors.push(`${at}: "${raw}" is not a repo of this project (one of ${keys.join(', ')})`);
  }
  return raw;
}
