/**
 * Gradle and Maven layout detection for the architecture-map generator
 * (PAN-6712 WI-3, WI-4; FR-3, FR-6).
 *
 * Gradle: every `include`d subproject of the root settings file with tracked
 * files is a package, and `project(':x')` in its build file is a dependency.
 * `includeFlat`, `includeBuild` and `projectDir` overrides are not read.
 *
 * A listed dir without tracked files adds a warning instead of a package; the
 * caller prefixes every warning with the repo key.
 */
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
