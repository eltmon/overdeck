/**
 * Skills that come with a project's installed npm packages (PAN-7837): find them, hash their text, and
 * copy the text a person confirmed into a snapshot.
 *
 * Only packages a manifest of the project names are read, and only from a `node_modules` directory inside
 * the project. The hash covers package name, path and bytes, not the version (D-12): a version bump with the
 * same text needs nothing, changed text needs a new confirmation.
 *
 * A leaf module: `sources.ts` and `catalog.ts` import it, so it takes the snapshot directory as an argument.
 * Server-reachable: every fs call is async.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';

export const PACKAGE_SKILLS_MAX_FILES = 2000;
export const PACKAGE_SKILLS_MAX_BYTES = 20 * 1024 * 1024;
/** Beside `skills/` in a snapshot: the packages it was made from. */
export const SNAPSHOT_PACKAGES_FILE = 'packages.json';
/** Directories below `skills/` in which a skill may lie; the pack scan of a snapshot goes no deeper. */
const MAX_SKILL_DEPTH = 3;
/** The registry url of an npm package pack: `npm:<pattern>`. */
export const NPM_URL_PREFIX = 'npm:';

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const SCOPE_PATTERN = /^@[a-z0-9~-][a-z0-9._~-]*\/\*$/i;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

export interface InstalledPackage {
  name: string;
  version: string | null;
  license: string | null;
}

export interface PackageSkillFile {
  /** Posix path below the package's `skills/`. */
  path: string;
  sha256: string;
}

export interface PackageWithSkills extends InstalledPackage {
  /** Real path of the installed package. */
  dir: string;
  /** Names the skills have once mounted. */
  skills: string[];
  files: PackageSkillFile[];
}

export interface InstalledPackageSkills {
  /** Named packages that match and hold skills. */
  packages: PackageWithSkills[];
  /** Direct dependencies of `packages` that hold skills and that the project does not name (D-13). */
  broughtAlong: InstalledPackage[];
  /** Named packages that match and hold no skill. */
  withoutSkills: InstalledPackage[];
  /** Named packages that match and are not installed. */
  notInstalled: string[];
  /** Named packages that match and hold skills that are not read, with the reason. */
  refused: Array<{ name: string; reason: string }>;
  /** 40 hex characters over the text of `packages`; null without packages. */
  hash: string | null;
}

/** True for an exact package name or `@scope/*`. */
export function isPackagePattern(pattern: string): boolean {
  return PACKAGE_NAME_PATTERN.test(pattern) || SCOPE_PATTERN.test(pattern);
}

/** Whether a package name is `pattern` or lies in its `@scope/*`. */
export function matchesPackage(name: string, pattern: string): boolean {
  return pattern.endsWith('/*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

function matches(name: string, patterns: readonly string[] | undefined): boolean {
  return !patterns || patterns.some((pattern) => matchesPackage(name, pattern));
}

const withoutScope = (name: string): string => name.slice(name.indexOf('/') + 1);

/**
 * `<package>-<directory>`, or the directory alone when it already starts with the package name. Two packages
 * of one maker may hold a directory of the same name (`table-state`), so the package is part of the name.
 */
function packageSkillName(shortName: string, dir: string): string {
  const name = dir === '' ? shortName : dir.startsWith(shortName) ? dir : `${shortName}-${dir}`;
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '');
}

/** Mounted names by skill directory (relative to the package's `skills/`); a second equal name takes its whole path. */
function packageSkillNames(shortName: string, dirs: readonly string[]): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const dir of [...dirs].sort((a, b) => a.localeCompare(b))) {
    let name = packageSkillName(shortName, posix.basename(dir));
    if (used.has(name)) name = packageSkillName(shortName, `${shortName}-${dir}`);
    used.add(name);
    names.set(dir, name);
  }
  return names;
}

/** Mounted names by skill directory of a snapshot (`skills/<package>/<directory>`). */
export function snapshotSkillNames(skillDirs: readonly string[]): Map<string, string> {
  const byPackage = new Map<string, string[]>();
  for (const dir of skillDirs) {
    const [, shortName = '', ...rest] = dir.split('/');
    byPackage.set(shortName, [...(byPackage.get(shortName) ?? []), rest.join('/')]);
  }
  const names = new Map<string, string>();
  for (const [shortName, dirs] of byPackage) {
    for (const [dir, name] of packageSkillNames(shortName, dirs)) names.set(posix.join('skills', shortName, dir), name);
  }
  return names;
}

/** Skill directories among `paths` (files below `skills/`): the topmost directory with a SKILL.md, as the pack scan does. */
function skillDirsOf(paths: readonly string[]): string[] {
  const dirs = paths
    .filter((path) => posix.basename(path) === 'SKILL.md')
    .map((path) => (posix.dirname(path) === '.' ? '' : posix.dirname(path)))
    .sort((a, b) => a.localeCompare(b));
  return dirs.filter((dir) => dir.split('/').length <= MAX_SKILL_DEPTH && !dirs.some((other) => other !== dir && (other === '' || dir.startsWith(`${other}/`))));
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function isRealDir(path: string): Promise<boolean> {
  return lstat(path).then((stats) => stats.isDirectory(), () => false);
}

async function childDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
      .map((entry) => join(dir, entry.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/** Directories a workspace list names: literal paths and `dir/*`, never outside `dir`. */
async function workspaceDirs(dir: string, manifest: Record<string, unknown> | null): Promise<string[]> {
  const declared = manifest?.['workspaces'];
  const patterns = Array.isArray(declared) ? strings(declared) : strings((declared as { packages?: unknown } | undefined)?.packages);
  try {
    const pnpm = parseYaml(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8')) as { packages?: unknown } | null;
    patterns.push(...strings(pnpm?.packages));
  } catch {
    // No pnpm workspace here, or one that cannot be read.
  }
  const dirs: string[] = [];
  for (const pattern of patterns) {
    const path = posix.normalize(pattern).replace(/\/+$/, '');
    if (isAbsolute(path) || path === '..' || path.startsWith('../')) continue;
    if (path.endsWith('/*')) dirs.push(...(await childDirs(join(dir, path.slice(0, -2)))));
    else if (!path.includes('*') && !path.startsWith('!')) dirs.push(join(dir, path));
  }
  return dirs;
}

/** Directories of the project's manifests: the root, its direct children (polyrepo), and the workspaces of each. */
async function manifestDirs(root: string): Promise<string[]> {
  const dirs = new Set<string>();
  for (const dir of [root, ...(await childDirs(root))]) {
    const manifest = await readJson(join(dir, 'package.json'));
    if (manifest) dirs.add(dir);
    if (!manifest && dir !== root) continue;
    for (const workspace of await workspaceDirs(dir, manifest)) dirs.add(workspace);
  }
  return [...dirs];
}

function dependencyNames(manifest: Record<string, unknown> | null, fields: readonly string[]): string[] {
  const names = new Set<string>();
  for (const field of fields) {
    const map = manifest?.[field];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const name of Object.keys(map)) if (PACKAGE_NAME_PATTERN.test(name)) names.add(name);
  }
  return [...names];
}

/** The installed package `name` as Node resolves it from `from`, looking no higher than `root`. */
async function findInstalled(name: string, from: string, root: string): Promise<string | null> {
  for (let dir = from; ; dir = dirname(dir)) {
    const rel = relative(root, dir);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const candidate = basename(dir) === 'node_modules' ? join(dir, name) : join(dir, 'node_modules', name);
    if (await lstat(join(candidate, 'package.json')).then(() => true, () => false)) return candidate;
    if (dir === root) return null;
  }
}

/** Text from a package.json for display: one line, no control characters. */
function label(value: unknown): string | null {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.trim() ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 120) : null;
}

function describePackage(name: string, manifest: Record<string, unknown> | null): InstalledPackage {
  const license = manifest?.['license'];
  return {
    name,
    version: label(manifest?.['version']),
    license: label(typeof license === 'object' && license ? (license as { type?: unknown }).type : license),
  };
}

class RefusedError extends Error {}

/** Every file below `skills`, by posix path, sorted. Throws RefusedError on a symlink or above the limits. */
async function listSkillFiles(skills: string): Promise<string[]> {
  const files: string[] = [];
  let bytes = 0;
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(skills, rel), { withFileTypes: true })) {
      const path = posix.join(rel, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) throw new RefusedError(`skills/${path} is a link or a special file`);
      files.push(path);
      bytes += (await lstat(join(skills, path))).size;
      if (files.length > PACKAGE_SKILLS_MAX_FILES) throw new RefusedError(`more than ${PACKAGE_SKILLS_MAX_FILES} files in skills/`);
      if (bytes > PACKAGE_SKILLS_MAX_BYTES) throw new RefusedError(`more than ${PACKAGE_SKILLS_MAX_BYTES / 1024 / 1024} MB in skills/`);
    }
  };
  await walk('');
  return files.sort();
}

async function hashFiles(skills: string, paths: readonly string[]): Promise<PackageSkillFile[]> {
  const files: PackageSkillFile[] = [];
  for (const path of paths) {
    files.push({ path, sha256: createHash('sha256').update(await readFile(join(skills, path))).digest('hex') });
  }
  return files;
}

/** The content hash that stands where a git pack has its commit. */
function hashPackages(packages: ReadonlyArray<{ name: string; files: readonly PackageSkillFile[] }>): string {
  const rows = packages.flatMap((pkg) => pkg.files.map((file) => [pkg.name, file.path, file.sha256]));
  rows.sort((a, b) => (a.join('\0') < b.join('\0') ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 40);
}

type PackageRead =
  | { kind: 'skills'; pkg: PackageWithSkills }
  | { kind: 'none'; pkg: InstalledPackage }
  | { kind: 'refused'; reason: string };

async function readPackage(name: string, dir: string, root: string): Promise<PackageRead> {
  const manifest = await readJson(join(dir, 'package.json'));
  const described = describePackage(name, manifest);
  const skills = join(dir, 'skills');
  const stats = await lstat(skills).catch(() => null);
  if (!stats) return { kind: 'none', pkg: described };
  const real = await realpath(dir);
  const rel = relative(root, real);
  if (rel.startsWith('..') || isAbsolute(rel)) return { kind: 'refused', reason: 'it is installed outside the project' };
  if (!rel.split(sep).includes('node_modules')) return { kind: 'refused', reason: 'it is a linked local package' };
  if (manifest?.['name'] !== name) return { kind: 'refused', reason: `the installed package is ${label(manifest?.['name']) ?? 'unnamed'}` };
  if (!stats.isDirectory()) return { kind: 'refused', reason: 'skills is a link or a special file' };
  try {
    const paths = await listSkillFiles(join(real, 'skills'));
    const dirs = skillDirsOf(paths);
    if (dirs.length === 0) return { kind: 'none', pkg: described };
    const files = await hashFiles(join(real, 'skills'), paths);
    return { kind: 'skills', pkg: { ...described, dir: real, skills: [...packageSkillNames(withoutScope(name), dirs).values()], files } };
  } catch (error) {
    if (error instanceof RefusedError) return { kind: 'refused', reason: error.message };
    throw error;
  }
}

/**
 * The skills of the installed packages the project at `root` names. `patterns` are exact names or `@scope/*`;
 * omitted means every named package. A package found in two versions counts once, as the first manifest sees it
 * (the root, then workspaces and child directories by name).
 */
export async function readInstalledPackageSkills(root: string, patterns?: readonly string[]): Promise<InstalledPackageSkills> {
  const result: InstalledPackageSkills = { packages: [], broughtAlong: [], withoutSkills: [], notInstalled: [], refused: [], hash: null };
  if (!(await isRealDir(root))) return result;
  const base = await realpath(root);
  const named = new Set<string>();
  const installed = new Map<string, string>();
  for (const dir of await manifestDirs(base)) {
    for (const name of dependencyNames(await readJson(join(dir, 'package.json')), DEPENDENCY_FIELDS)) {
      named.add(name);
      if (installed.has(name) || !matches(name, patterns)) continue;
      const found = await findInstalled(name, dir, base);
      if (found) installed.set(name, found);
    }
  }
  const brought = new Map<string, InstalledPackage>();
  for (const [name, dir] of [...installed].sort(([a], [b]) => a.localeCompare(b))) {
    const read = await readPackage(name, dir, base);
    if (read.kind === 'refused') result.refused.push({ name, reason: read.reason });
    else if (read.kind === 'none') result.withoutSkills.push(read.pkg);
    else {
      result.packages.push(read.pkg);
      for (const dependency of dependencyNames(await readJson(join(read.pkg.dir, 'package.json')), ['dependencies'])) {
        if (named.has(dependency) || brought.has(dependency)) continue;
        const found = await findInstalled(dependency, read.pkg.dir, base);
        if (!found) continue;
        const other = await readPackage(dependency, found, base);
        if (other.kind === 'skills') brought.set(dependency, { name: dependency, version: other.pkg.version, license: other.pkg.license });
      }
    }
  }
  result.notInstalled = [...named].filter((name) => matches(name, patterns) && !installed.has(name)).sort((a, b) => a.localeCompare(b));
  result.broughtAlong = [...brought.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (result.packages.length > 0) result.hash = hashPackages(result.packages);
  return result;
}

/** The content hash of the packages among `packages` that `pattern` matches; null when none does. */
export function packagesHash(packages: readonly PackageWithSkills[], pattern: string): string | null {
  const matching = packages.filter((pkg) => matchesPackage(pkg.name, pattern));
  return matching.length > 0 ? hashPackages(matching) : null;
}

/** Rows without paths and file hashes, as `pan skills packages --json` prints them. */
export function packageRows(installed: InstalledPackageSkills): {
  packages: Array<InstalledPackage & { skills: string[] }>;
  broughtAlong: InstalledPackage[];
  refused: InstalledPackageSkills['refused'];
} {
  return {
    packages: installed.packages.map(({ name, version, license, skills }) => ({ name, version, license, skills })),
    broughtAlong: installed.broughtAlong,
    refused: installed.refused,
  };
}

/**
 * Copy the text of `installed` to `dir` as `skills/<package without scope>/…`, with `packages.json` beside it.
 * The copy is hashed again before it is renamed into place, so `dir` never holds text other than its hash says.
 */
export async function snapshotPackageSkills(dir: string, installed: InstalledPackageSkills): Promise<void> {
  if (!installed.hash || basename(dir) !== installed.hash) throw new Error('a snapshot needs a directory named by its hash');
  if (await isRealDir(dir)) return;
  const tmp = `${dir}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const copies: Array<{ name: string; files: PackageSkillFile[] }> = [];
    for (const pkg of installed.packages) {
      const target = join(tmp, 'skills', withoutScope(pkg.name));
      for (const { path } of pkg.files) {
        await mkdir(dirname(join(target, path)), { recursive: true });
        await writeFile(join(target, path), await readFile(join(pkg.dir, 'skills', path)));
      }
      copies.push({ name: pkg.name, files: await hashFiles(target, pkg.files.map((file) => file.path)) });
    }
    if (hashPackages(copies) !== installed.hash) throw new Error('the installed packages changed while they were copied; try again');
    const packages = installed.packages.map(({ name, version, license }): InstalledPackage => ({ name, version, license }));
    await writeFile(join(tmp, SNAPSHOT_PACKAGES_FILE), `${JSON.stringify(packages, null, 2)}\n`, 'utf8');
    await rename(tmp, dir).catch(async (error: unknown) => {
      if (!(await isRealDir(dir))) throw error;
    });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Content hash of one skill directory of a snapshot; null when it cannot be read. */
export async function hashSkillDir(dir: string): Promise<string | null> {
  try {
    return hashPackages([{ name: '', files: await hashFiles(dir, await listSkillFiles(dir)) }]);
  } catch {
    return null;
  }
}

/** The packages a snapshot was made from; empty when its list cannot be read. */
export async function readSnapshotPackages(dir: string): Promise<InstalledPackage[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, SNAPSHOT_PACKAGES_FILE), 'utf8'));
    return Array.isArray(parsed)
      ? parsed.map((row: Record<string, unknown>) => describePackage(String(row['name']), row))
      : [];
  } catch {
    return [];
  }
}
