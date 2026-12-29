/**
 * Npm package packs (PAN-7837): add, update and sync a pack whose text is the skills of a project's
 * installed npm packages (`./npm-packages.ts` reads them).
 *
 * One registry entry serves every project: `projects.<key>` lists the content hashes a person confirmed
 * there. A launch mounts the snapshot of the text installed in its own directory, and only when its project
 * confirmed that text, so a changed `node_modules` never instructs an agent before a person has seen it (D-12).
 */
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { issueIdFromWorkspacePath } from '../xbrief/io.js';
import { KNOWN_PACKS, readPackManifest } from './adapters.js';
import {
  hashSkillDir,
  isPackagePattern,
  matchesPackage,
  NPM_URL_PREFIX,
  packageRows,
  packagesHash,
  readInstalledPackageSkills,
  snapshotPackageSkills,
  type InstalledPackage,
  type InstalledPackageSkills,
} from './npm-packages.js';
import {
  getPack,
  listPacks,
  MAX_CONFIRMED_HASHES,
  packExtractDir,
  PackSourceError,
  writePackEntry,
  type ConfirmPack,
  type PackPreview,
} from './sources.js';

const INSTALLED_REF = 'installed';

/** A project and the checkout whose installed packages are read. */
export interface PackageProject {
  key: string;
  root: string;
}

export interface PackagePackRef {
  id: string;
  /** `npm:<pattern>` */
  url: string;
  pattern: string;
}

/**
 * The npm package pack a pack id or `npm:<name or @scope/*>` names: a known or registered one, or a new id
 * `npm-<name>`. Null when `spec` names a pack from git or no pack. Throws on an invalid `npm:` pattern.
 */
export async function resolvePackagePack(spec: string): Promise<PackagePackRef | null> {
  if (spec.startsWith(NPM_URL_PREFIX)) {
    const pattern = spec.slice(NPM_URL_PREFIX.length);
    if (!isPackagePattern(pattern)) throw new PackSourceError('bad-id', `invalid npm package: ${JSON.stringify(pattern)}; use a name or @scope/*`);
    const known = Object.values(KNOWN_PACKS).find((pack) => pack.url === spec);
    const id = known?.id ?? `npm-${pattern.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
    return { id, url: spec, pattern };
  }
  const known = Object.prototype.hasOwnProperty.call(KNOWN_PACKS, spec) ? KNOWN_PACKS[spec]?.url : undefined;
  const url = known ?? (await getPack(spec))?.url;
  return url?.startsWith(NPM_URL_PREFIX) ? { id: spec, url, pattern: url.slice(NPM_URL_PREFIX.length) } : null;
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/**
 * The checkout a launch in `cwd` reads: the nearest directory upward that is a git checkout, an issue
 * workspace or the project itself, so a polyrepo workspace is read as a whole.
 */
export async function packageRootFor(cwd: string, projectPath: string | null): Promise<string> {
  const start = resolve(cwd);
  const project = projectPath ? resolve(projectPath) : null;
  for (let dir = start; ; dir = dirname(dir)) {
    if (dir === project || issueIdFromWorkspacePath(dir) || (await exists(join(dir, '.git')))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

function noPackagesMessage(ref: PackagePackRef, project: PackageProject, installed: InstalledPackageSkills): string {
  const scope = ref.pattern.endsWith('/*') ? ref.pattern.slice(0, -2) : null;
  const parts = [`${project.key} names no ${scope ? `${scope} package` : `package ${ref.pattern}`} that ships skills`];
  const names = (rows: ReadonlyArray<{ name: string }>): string => rows.map((row) => row.name).join(', ');
  if (installed.withoutSkills.length > 0) parts.push(`without skills: ${names(installed.withoutSkills)}`);
  if (installed.notInstalled.length > 0) parts.push(`named but not installed: ${installed.notInstalled.join(', ')}`);
  for (const { name, reason } of installed.refused) parts.push(`${name} was not read: ${reason}`);
  return parts.join('; ');
}

/** Skills added, removed and changed between two snapshots; undefined when the older one is no longer on disk. */
async function snapshotDiff(oldDir: string, newDir: string): Promise<PackPreview['diff']> {
  if (!(await exists(oldDir))) return undefined;
  const [before, after] = await Promise.all([readPackManifest(oldDir, 'npm-packages'), readPackManifest(newDir, 'npm-packages')]);
  const old = new Map(before.skills.map((skill) => [skill.name, skill.dir]));
  const names = new Set(after.skills.map((skill) => skill.name));
  const changed: string[] = [];
  for (const skill of after.skills) {
    const dir = old.get(skill.name);
    if (dir && (await hashSkillDir(join(oldDir, dir))) !== (await hashSkillDir(join(newDir, skill.dir)))) changed.push(skill.name);
  }
  return {
    added: after.skills.map((skill) => skill.name).filter((name) => !old.has(name)),
    removed: before.skills.map((skill) => skill.name).filter((name) => !names.has(name)),
    changed,
    newCapabilities: [],
  };
}

/**
 * Preview the text the project's packages hold now, and record it as confirmed for this project only when
 * `confirm` resolves true. Used to add the pack, to add a further project, and after a change. Nothing is asked
 * (`upToDate`) when this project's newest confirmed text is the installed one. Confirming turns nothing on.
 */
export async function confirmPackagePack(
  ref: PackagePackRef,
  project: PackageProject,
  confirm: ConfirmPack,
): Promise<{ written: boolean; upToDate: boolean; preview: PackPreview }> {
  const { id, url, pattern } = ref;
  const entry = await getPack(id);
  if (entry && entry.url !== url) throw new PackSourceError('exists', `pack ${id} is already registered from ${entry.url}`);
  const installed = await readInstalledPackageSkills(project.root, [pattern]);
  if (!installed.hash) throw new PackSourceError('no-packages', noPackagesMessage(ref, project, installed));
  const commit = installed.hash;
  const dir = packExtractDir(id, commit);
  await snapshotPackageSkills(dir, installed);
  const confirmed = entry?.projects?.[project.key] ?? [];
  const previous = confirmed[0];
  const preview: PackPreview = {
    id,
    url,
    ref: INSTALLED_REF,
    commit,
    adapter: 'npm-packages',
    manifest: await readPackManifest(dir, 'npm-packages'),
    packages: {
      project: project.key,
      loaded: installed.packages.map(({ name, version, license, skills }) => ({ name, version, license, skills })),
      broughtAlong: installed.broughtAlong,
      withoutSkills: installed.withoutSkills,
      refused: installed.refused,
    },
  };
  if (previous === commit) return { written: false, upToDate: true, preview };
  if (previous) {
    preview.previousCommit = previous;
    const diff = await snapshotDiff(packExtractDir(id, previous), dir);
    if (diff) preview.diff = diff;
  }
  if (!(await confirm(preview))) return { written: false, upToDate: false, preview };
  // Read again: the confirmation may have taken minutes, and another project may have been added meanwhile.
  const projects = { ...(await getPack(id))?.projects };
  projects[project.key] = [commit, ...(projects[project.key] ?? []).filter((hash) => hash !== commit)].slice(0, MAX_CONFIRMED_HASHES);
  await writePackEntry({ id, url, ref: INSTALLED_REF, commit, adapter: 'npm-packages', projects });
  return { written: true, upToDate: false, preview };
}

/** `confirmed`: a launch may mount the installed text. `changed`: other text was confirmed. `new`: none was. */
export type PackageState = 'confirmed' | 'changed' | 'new';

export interface PackageStatusRow extends InstalledPackage {
  skills: string[];
  /** What preview and add take as `id`: the pack that covers the package, or `npm:<name>`. */
  packId: string;
  /** The pack is registered, for this project or another one. */
  added: boolean;
  state: PackageState;
}

/** The packages with skills a project names, each with the pack that covers it and whether its text is confirmed there. */
export async function listProjectPackages(project: PackageProject): Promise<{
  project: string;
  packages: PackageStatusRow[];
  broughtAlong: InstalledPackage[];
  refused: InstalledPackageSkills['refused'];
}> {
  const [installed, registered] = await Promise.all([readInstalledPackageSkills(project.root), listPacks()]);
  const rows = packageRows(installed);
  const packs = registered.filter((entry) => entry.adapter === 'npm-packages');
  const here = packs.filter((entry) => entry.projects?.[project.key]);
  const known = Object.entries(KNOWN_PACKS).flatMap(([id, pack]) => (pack.adapter === 'npm-packages' && pack.url ? [{ id, url: pack.url }] : []));
  // A pack this project confirmed wins, then a known pack, then one another project uses.
  const candidates = [...here, ...known, ...packs];
  const packages = rows.packages.map((pkg): PackageStatusRow => {
    const pack = candidates.find((entry) => matchesPackage(pkg.name, entry.url.slice(NPM_URL_PREFIX.length)));
    const confirmed = here.find((entry) => entry.id === pack?.id)?.projects?.[project.key];
    const hash = pack ? packagesHash(installed.packages, pack.url.slice(NPM_URL_PREFIX.length)) : null;
    return {
      ...pkg,
      packId: pack?.id ?? `${NPM_URL_PREFIX}${pkg.name}`,
      added: packs.some((entry) => entry.id === pack?.id),
      state: !confirmed ? 'new' : hash && confirmed.includes(hash) ? 'confirmed' : 'changed',
    };
  });
  return { project: project.key, ...rows, packages };
}

/** The content hash of the text installed at `root` for a pack url; null when no matching package holds skills. */
export async function installedPackageHash(root: string, url: string): Promise<string | null> {
  return (await readInstalledPackageSkills(root, [url.slice(NPM_URL_PREFIX.length)])).hash;
}

/**
 * Rebuild the missing snapshots of a registered pack from the installed packages. Only text whose hash its
 * project confirmed is copied. Returns the projects whose newest confirmed text is not on this machine.
 */
export async function syncPackagePack(
  id: string,
  rootOf: (projectKey: string) => Promise<string | null>,
): Promise<{ commit: string; missing: string[] }> {
  const entry = await getPack(id);
  if (!entry || entry.adapter !== 'npm-packages') throw new PackSourceError('unknown-pack', `unknown npm package pack: ${id}`);
  const missing: string[] = [];
  for (const [projectKey, hashes] of Object.entries(entry.projects ?? {})) {
    if (await exists(packExtractDir(id, hashes[0]!))) continue;
    const root = await rootOf(projectKey);
    if (root) {
      const installed = await readInstalledPackageSkills(root, [entry.url.slice(NPM_URL_PREFIX.length)]);
      if (installed.hash && hashes.includes(installed.hash)) await snapshotPackageSkills(packExtractDir(id, installed.hash), installed);
    }
    if (!(await exists(packExtractDir(id, hashes[0]!)))) missing.push(projectKey);
  }
  return { commit: entry.commit, missing };
}
