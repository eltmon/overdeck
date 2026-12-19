/**
 * Boxes, cover globs and groups for the architecture-map generator
 * (PAN-6712 WI-7; D-6, D-7, D-8, D-9; FR-4, FR-5, NFR-4).
 *
 * Each repo gets a root box for the tracked files no package covers, then one
 * box per detected package, sorted by dir. Cover globs keep a file inside a
 * nested package out of the enclosing box: the walker emits `<D>/*` for the
 * files directly in a directory D and `<C>/**` for a child directory with no
 * package inside it, and descends only into directories that hold a package.
 */
import type { ArchMapBox, ArchMapBoxKind, ArchMapGroup } from '@overdeck/contracts';

import type { BoxOf, BoxRef, DetectedPackage, RepoScan } from './types.js';

export const MAX_GENERATED_BOXES = 500;
export const MAX_COVER_GLOBS = 200;

const MAX_ID_LENGTH = 64;
const MAX_LABEL_LENGTH = 120;
const MAX_GLOB_LENGTH = 256;
const UNWRITABLE_GLOB_CHARS = /[*?{}\\]/;
const ROOT_BOOKKEEPING_DIRS = new Set(['.pan', '.overdeck']);

/** D-6: a box or group id that `validateArchMap` accepts, derived from a name. */
export function slugBoxId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '');
  return (slug === '' ? 'box' : slug).slice(0, MAX_ID_LENGTH);
}

interface DirNode {
  hasFiles: boolean;
  children: Map<string, DirNode>;
}

function newNode(): DirNode {
  return { hasFiles: false, children: new Map() };
}

function buildTree(files: readonly string[], prefix: string): DirNode {
  const root = newNode();
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const segments = file.slice(prefix.length).split('/');
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      let child = node.children.get(segment);
      if (child === undefined) {
        child = newNode();
        node.children.set(segment, child);
      }
      node = child;
    }
    node.hasFiles = true;
  }
  return root;
}

function joinPath(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

/**
 * D-7: the globs for the box at `dir` ('' = repo root) when `excludeDirs` are
 * the package dirs strictly inside it. Null when it would take more than
 * `MAX_COVER_GLOBS` globs; `[]` when nothing is left to cover. `onSkip`
 * receives each path that cannot be written as a map glob.
 */
export function coverGlobs(
  files: readonly string[],
  dir: string,
  excludeDirs: readonly string[],
  onSkip: (path: string) => void = () => {},
): string[] | null {
  const prefix = dir === '' ? '' : `${dir}/`;
  const excludes = new Set(excludeDirs.filter((exclude) => exclude !== dir && exclude.startsWith(prefix)));
  if (excludes.size === 0) return [dir === '' ? '**' : `${dir}/**`];

  const holdsExclude = (path: string): boolean => [...excludes].some((exclude) => exclude.startsWith(`${path}/`));
  const globs: string[] = [];
  const emit = (path: string, suffix: '*' | '**'): void => {
    const glob = path === '' ? suffix : `${path}/${suffix}`;
    if (glob.length > MAX_GLOB_LENGTH) onSkip(path);
    else globs.push(glob);
  };

  const walk = (path: string, node: DirNode): void => {
    if (node.hasFiles) emit(path, '*');
    for (const name of [...node.children.keys()].sort()) {
      const child = joinPath(path, name);
      if (path === '' && ROOT_BOOKKEEPING_DIRS.has(name)) continue;
      if (excludes.has(child)) continue;
      if (UNWRITABLE_GLOB_CHARS.test(name)) {
        onSkip(child);
        continue;
      }
      const childNode = node.children.get(name) as DirNode;
      if (holdsExclude(child)) walk(child, childNode);
      else emit(child, '**');
    }
  };
  walk(dir, buildTree(files, prefix));
  return globs.length > MAX_COVER_GLOBS ? null : globs;
}

export interface BuiltBoxes {
  groups: ArchMapGroup[];
  boxes: ArchMapBox[];
  refs: BoxRef[];
  warnings: string[];
}

/** Hands out unique ids: a taken id gets `-2`, `-3`, … with the base cut to fit 64 characters. */
function idAllocator(): (base: string) => string {
  const taken = new Set<string>();
  return (base) => {
    let id = base;
    for (let n = 2; taken.has(id); n++) {
      const suffix = `-${n}`;
      id = `${base.slice(0, MAX_ID_LENGTH - suffix.length)}${suffix}`;
    }
    taken.add(id);
    return id;
  };
}

function cutLabel(label: string): string {
  return label.slice(0, MAX_LABEL_LENGTH);
}

function packageKind(pkg: DetectedPackage): ArchMapBoxKind {
  return pkg.layout === 'npm-workspaces' || pkg.layout === 'pnpm-workspaces' ? 'package' : 'module';
}

function isJsLayout(pkg: DetectedPackage): boolean {
  return pkg.layout === 'npm-workspaces' || pkg.layout === 'pnpm-workspaces';
}

export function buildBoxes(scans: readonly RepoScan[], opts: { polyrepo: boolean; projectKey: string }): BuiltBoxes {
  const packageCount = scans.reduce((sum, scan) => sum + (scan.files === null ? 0 : scan.packages.length), 0);
  const groups: ArchMapGroup[] = [];
  const boxes: ArchMapBox[] = [];
  const refs: BoxRef[] = [];
  const warnings: string[] = [];
  const boxId = idAllocator();
  const groupId = idAllocator();

  for (const scan of scans) {
    const group = opts.polyrepo ? groupId(slugBoxId(scan.key)) : undefined;
    if (group !== undefined) groups.push({ id: group, label: cutLabel(scan.key) });
    const withGroup = (box: ArchMapBox): ArchMapBox => (group === undefined ? box : { ...box, group });
    const rootLabel = (hasPackages: boolean): string => {
      const base = opts.polyrepo ? scan.key : (scan.rootName ?? opts.projectKey);
      return cutLabel(hasPackages ? `${base} (root)` : base);
    };

    if (scan.files === null) {
      warnings.push(`${scan.key}: ${scan.dir} is not a readable git checkout; one box covers the whole repo`);
      const id = boxId(slugBoxId(scan.key));
      boxes.push(withGroup({ id, label: rootLabel(false), paths: [{ repo: scan.key, globs: ['**'] }] }));
      refs.push({ repo: scan.key, dir: '', boxId: id, jsName: null });
      continue;
    }

    const files = scan.files;
    const onSkip = (path: string): void => {
      const warning = `${scan.key}: skipped ${path}: it cannot be written as a map glob`;
      if (!warnings.includes(warning)) warnings.push(warning);
    };
    const packages = [...scan.packages]
      .filter((pkg) => {
        const writable = !UNWRITABLE_GLOB_CHARS.test(pkg.dir) && pkg.dir.length + 3 <= MAX_GLOB_LENGTH;
        if (!writable) onSkip(pkg.dir);
        return writable;
      })
      .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
    const packageDirs = packages.map((pkg) => pkg.dir);

    let rootGlobs = coverGlobs(files, '', packageDirs, onSkip);
    if (rootGlobs === null) {
      warnings.push(`${scan.key}: repo root needs more than ${MAX_COVER_GLOBS} globs; its box also covers nested packages`);
      rootGlobs = ['**'];
    }
    if (rootGlobs.length > 0) {
      const id = boxId(slugBoxId(scan.key));
      boxes.push(withGroup({ id, label: rootLabel(packages.length > 0), paths: [{ repo: scan.key, globs: rootGlobs }] }));
      refs.push({ repo: scan.key, dir: '', boxId: id, jsName: null });
    }

    for (const pkg of packages) {
      let globs = coverGlobs(files, pkg.dir, packageDirs, onSkip);
      if (globs === null) {
        warnings.push(`${scan.key}: ${pkg.dir} needs more than ${MAX_COVER_GLOBS} globs; its box also covers nested packages`);
        globs = [`${pkg.dir}/**`];
      }
      // Every file of this package sits inside nested packages: keep a box that covers its own top level.
      if (globs.length === 0) globs = [`${pkg.dir}/*`];
      const base = opts.polyrepo
        ? `${slugBoxId(scan.key)}.${slugBoxId(pkg.name)}`.slice(0, MAX_ID_LENGTH)
        : slugBoxId(pkg.name);
      const id = boxId(base);
      boxes.push(
        withGroup({ id, label: cutLabel(pkg.name), kind: packageKind(pkg), paths: [{ repo: scan.key, globs }] }),
      );
      refs.push({ repo: scan.key, dir: pkg.dir, boxId: id, jsName: isJsLayout(pkg) ? pkg.name : null });
    }

    if (boxes.length > MAX_GENERATED_BOXES) {
      throw new Error(`the project has ${packageCount} packages; a map holds at most ${MAX_GENERATED_BOXES} boxes`);
    }
  }

  return { groups, boxes, refs, warnings };
}

/**
 * The box a repo path belongs to: the package whose dir is the longest
 * prefix of the path, else the repo's root box, else null.
 */
export function makeBoxResolver(refs: readonly BoxRef[]): BoxOf {
  const byRepo = new Map<string, BoxRef[]>();
  for (const ref of refs) {
    const list = byRepo.get(ref.repo) ?? [];
    list.push(ref);
    byRepo.set(ref.repo, list);
  }
  for (const list of byRepo.values()) list.sort((a, b) => b.dir.length - a.dir.length);

  return (repo, path) => {
    const list = byRepo.get(repo);
    if (list === undefined) return null;
    for (const ref of list) {
      if (ref.dir === '') return ref.boxId;
      if (path === ref.dir || path.startsWith(`${ref.dir}/`)) return ref.boxId;
    }
    return null;
  };
}
