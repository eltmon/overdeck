/**
 * Gradle and Maven layout detection for the architecture-map generator
 * (PAN-6712 WI-3, WI-4; FR-3, FR-6).
 *
 * Gradle: every `include`d subproject of the root settings file with tracked
 * files is a package, and `project(':x')` in its build file is a dependency.
 * `includeFlat`, `includeBuild` and `projectDir` overrides are not read.
 *
 * Maven: `<modules>` of the root `pom.xml`, followed into each module's pom
 * up to depth 5, are packages named by their artifactId; a `<dependency>` on
 * a sibling module's artifactId is a dependency. Modules that profiles add
 * are not read.
 *
 * A listed dir without tracked files adds a warning instead of a package; the
 * caller prefixes every warning with the repo key.
 */
import { posix } from 'node:path';

import type { DetectedDependency, DetectedPackage, LayoutResult, ReadText } from './types.js';

const INCLUDE_PATTERN = /\binclude\b\s*\(?([^\n)]*)/g;
const STRING_LITERAL_PATTERN = /'([^'\n]*)'|"([^"\n]*)"/g;
const GRADLE_PROJECT_PATTERN = /project\(\s*(?:path\s*[:=]\s*)?['"](:[^'"]+)['"]/g;

/** Repo-relative dirs that hold at least one tracked file. */
function dirsWithFiles(files: readonly string[]): (dir: string) => boolean {
  return (dir) => files.some((file) => file.startsWith(`${dir}/`));
}

function dedupeDependencies(dependencies: readonly DetectedDependency[]): DetectedDependency[] {
  const seen = new Set<string>();
  const out: DetectedDependency[] = [];
  for (const dependency of dependencies) {
    const key = `${dependency.fromDir}\0${dependency.toDir}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dependency);
  }
  return out;
}

function gradlePathToDir(path: string): string {
  return path.replace(/^:/, '').replace(/:/g, '/');
}

function gradleIncludes(settings: string): string[] {
  const paths: string[] = [];
  for (const include of settings.matchAll(INCLUDE_PATTERN)) {
    for (const literal of include[1].matchAll(STRING_LITERAL_PATTERN)) {
      const path = (literal[1] ?? literal[2] ?? '').trim();
      if (path.replace(/^:/, '') !== '') paths.push(path);
    }
  }
  return paths;
}

export async function detectGradleLayout(files: readonly string[], readText: ReadText): Promise<LayoutResult> {
  const tracked = new Set(files);
  const settingsFile = tracked.has('settings.gradle.kts')
    ? 'settings.gradle.kts'
    : tracked.has('settings.gradle')
      ? 'settings.gradle'
      : null;
  if (settingsFile === null) return { packages: [], dependencies: [], warnings: [] };
  const settings = await readText(settingsFile);
  if (settings === null) return { packages: [], dependencies: [], warnings: [] };

  const hasFiles = dirsWithFiles(files);
  const warnings: string[] = [];
  const byDir = new Map<string, DetectedPackage>();
  for (const path of gradleIncludes(settings)) {
    const dir = gradlePathToDir(path);
    if (byDir.has(dir)) continue;
    if (!hasFiles(dir)) {
      warnings.push(`gradle lists ${dir}, which has no tracked files`);
      continue;
    }
    byDir.set(dir, { dir, name: path.replace(/^:/, ''), layout: 'gradle' });
  }
  const packages = [...byDir.values()].sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));

  const dependencies: DetectedDependency[] = [];
  for (const pkg of packages) {
    const buildFile = tracked.has(`${pkg.dir}/build.gradle.kts`)
      ? `${pkg.dir}/build.gradle.kts`
      : tracked.has(`${pkg.dir}/build.gradle`)
        ? `${pkg.dir}/build.gradle`
        : null;
    if (buildFile === null) continue;
    const text = await readText(buildFile);
    if (text === null) continue;
    for (const match of text.matchAll(GRADLE_PROJECT_PATTERN)) {
      const toDir = gradlePathToDir(match[1]);
      if (toDir !== pkg.dir && byDir.has(toDir)) dependencies.push({ fromDir: pkg.dir, toDir });
    }
  }
  return { packages, dependencies: dedupeDependencies(dependencies), warnings };
}

const MAX_POM_DEPTH = 5;
const XML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const MODULES_BLOCK_PATTERN = /<modules>([\s\S]*?)<\/modules>/g;
const MODULE_PATTERN = /<module>([\s\S]*?)<\/module>/g;
const DEPENDENCY_PATTERN = /<dependency>([\s\S]*?)<\/dependency>/g;
const ARTIFACT_ID_PATTERN = /<artifactId>([\s\S]*?)<\/artifactId>/;

function stripBlocks(text: string, tags: readonly string[]): string {
  return tags.reduce((out, tag) => out.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g'), ''), text);
}

/** The project's own artifactId, ignoring the parent's, dependencies', plugins' and profiles'. */
export function pomArtifactId(text: string): string | null {
  const own = stripBlocks(text.replace(XML_COMMENT_PATTERN, ''), [
    'parent',
    'dependencies',
    'dependencyManagement',
    'build',
    'profiles',
  ]);
  const match = ARTIFACT_ID_PATTERN.exec(own);
  const id = match?.[1].trim() ?? '';
  return id === '' ? null : id;
}

function pomModules(text: string): string[] {
  const own = stripBlocks(text.replace(XML_COMMENT_PATTERN, ''), ['profiles']);
  const modules: string[] = [];
  for (const block of own.matchAll(MODULES_BLOCK_PATTERN)) {
    for (const module of block[1].matchAll(MODULE_PATTERN)) {
      const name = module[1].trim();
      if (name !== '') modules.push(name);
    }
  }
  return modules;
}

function pomDependencyArtifactIds(text: string): string[] {
  const own = stripBlocks(text.replace(XML_COMMENT_PATTERN, ''), ['dependencyManagement', 'build', 'profiles']);
  const ids: string[] = [];
  for (const dependency of own.matchAll(DEPENDENCY_PATTERN)) {
    const id = ARTIFACT_ID_PATTERN.exec(dependency[1])?.[1].trim();
    if (id) ids.push(id);
  }
  return ids;
}

export async function detectMavenLayout(files: readonly string[], readText: ReadText): Promise<LayoutResult> {
  const tracked = new Set(files);
  if (!tracked.has('pom.xml')) return { packages: [], dependencies: [], warnings: [] };

  const hasFiles = dirsWithFiles(files);
  const warnings: string[] = [];
  const modules = new Map<string, { pkg: DetectedPackage; pom: string | null }>();
  const pomFile = (dir: string): string => (dir === '' ? 'pom.xml' : `${dir}/pom.xml`);

  // Breadth-first from the root pom (depth 0); a module found in a pom at depth d sits at depth d + 1.
  let level: string[] = [''];
  for (let depth = 0; depth < MAX_POM_DEPTH && level.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      const text = tracked.has(pomFile(dir)) ? await readText(pomFile(dir)) : null;
      if (text === null) continue;
      for (const module of pomModules(text)) {
        const moduleDir = posix.normalize(posix.join(dir, module)).replace(/\/+$/, '');
        if (moduleDir === '.' || moduleDir === '..' || moduleDir.startsWith('../')) {
          if (moduleDir !== '.') warnings.push(`pom module ${module} leaves the repo`);
          continue;
        }
        if (modules.has(moduleDir)) continue;
        if (!hasFiles(moduleDir)) {
          warnings.push(`maven lists ${moduleDir}, which has no tracked files`);
          continue;
        }
        const pom = tracked.has(pomFile(moduleDir)) ? await readText(pomFile(moduleDir)) : null;
        const name = (pom === null ? null : pomArtifactId(pom)) ?? posix.basename(moduleDir);
        modules.set(moduleDir, { pkg: { dir: moduleDir, name, layout: 'maven' }, pom });
        next.push(moduleDir);
      }
    }
    level = next;
  }

  const packages = [...modules.values()]
    .map((entry) => entry.pkg)
    .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const dirByArtifact = new Map<string, string>();
  for (const pkg of packages) if (!dirByArtifact.has(pkg.name)) dirByArtifact.set(pkg.name, pkg.dir);

  const dependencies: DetectedDependency[] = [];
  for (const pkg of packages) {
    const pom = modules.get(pkg.dir)?.pom ?? null;
    if (pom === null) continue;
    for (const artifactId of pomDependencyArtifactIds(pom)) {
      const toDir = dirByArtifact.get(artifactId);
      if (toDir !== undefined && toDir !== pkg.dir) dependencies.push({ fromDir: pkg.dir, toDir });
    }
  }
  return { packages, dependencies: dedupeDependencies(dependencies), warnings };
}
