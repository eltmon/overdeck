/**
 * npm, bun, yarn and pnpm workspace detection for the architecture-map
 * generator (PAN-6712 WI-2, FR-2).
 *
 * Patterns come from the root `package.json` `workspaces` (an array, or
 * `{ packages: [...] }`) and from `pnpm-workspace.yaml` `packages:`. Every
 * tracked `package.json` outside the repo root whose directory matches a
 * positive pattern and no `!` negation is a member. JS edges come from the
 * import scan, so `dependencies` is always empty.
 */
import { posix } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { globToRegExp } from '../match.js';
import type { DetectedPackage, LayoutResult, ReadText } from './types.js';

const ROOT_PACKAGE_JSON = 'package.json';
const PNPM_WORKSPACE_FILE = 'pnpm-workspace.yaml';

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function workspacePatterns(parsed: unknown): string[] {
  if (parsed === null || typeof parsed !== 'object') return [];
  const workspaces = (parsed as { workspaces?: unknown }).workspaces;
  if (Array.isArray(workspaces)) return stringArray(workspaces);
  if (workspaces !== null && typeof workspaces === 'object') {
    return stringArray((workspaces as { packages?: unknown }).packages);
  }
  return [];
}

function normalizePattern(pattern: string): string {
  return pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '');
}

interface CompiledPatterns {
  positive: RegExp[];
  negative: RegExp[];
}

function compilePatterns(patterns: readonly string[]): CompiledPatterns {
  const positive: RegExp[] = [];
  const negative: RegExp[] = [];
  for (const raw of patterns) {
    const isNegation = raw.trim().startsWith('!');
    const pattern = normalizePattern(isNegation ? raw.trim().slice(1) : raw);
    if (pattern === '') continue;
    (isNegation ? negative : positive).push(globToRegExp(pattern));
  }
  return { positive, negative };
}

function matches(compiled: CompiledPatterns, dir: string): boolean {
  return compiled.positive.some((re) => re.test(dir)) && !compiled.negative.some((re) => re.test(dir));
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The `name` string of a root `package.json`, else null (also for invalid JSON). */
export function readRootPackageName(text: string | null): string | null {
  if (text === null) return null;
  const parsed = parseJson(text);
  if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object') return null;
  const name = (parsed.value as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : null;
}

export async function detectJsLayout(files: readonly string[], readText: ReadText): Promise<LayoutResult> {
  const tracked = new Set(files);
  const warnings: string[] = [];
  const npmPatterns: string[] = [];
  const pnpmPatterns: string[] = [];

  if (tracked.has(ROOT_PACKAGE_JSON)) {
    const text = await readText(ROOT_PACKAGE_JSON);
    if (text !== null) {
      const parsed = parseJson(text);
      if (parsed.ok) npmPatterns.push(...workspacePatterns(parsed.value));
      else warnings.push(`${ROOT_PACKAGE_JSON} is not valid JSON; its workspaces were not read`);
    }
  }

  if (tracked.has(PNPM_WORKSPACE_FILE)) {
    const text = await readText(PNPM_WORKSPACE_FILE);
    if (text !== null) {
      try {
        const parsed: unknown = parseYaml(text);
        if (parsed !== null && typeof parsed === 'object') {
          pnpmPatterns.push(...stringArray((parsed as { packages?: unknown }).packages));
        }
      } catch {
        warnings.push(`${PNPM_WORKSPACE_FILE} is not valid YAML; its workspaces were not read`);
      }
    }
  }

  if (npmPatterns.length === 0 && pnpmPatterns.length === 0) {
    return { packages: [], dependencies: [], warnings };
  }

  const npm = compilePatterns(npmPatterns);
  const all = compilePatterns([...npmPatterns, ...pnpmPatterns]);
  const candidates = [
    ...new Set(
      files
        .filter((file) => posix.basename(file) === ROOT_PACKAGE_JSON)
        .map((file) => posix.dirname(file))
        .filter((dir) => dir !== '.'),
    ),
  ].sort();

  const packages: DetectedPackage[] = [];
  for (const dir of candidates) {
    if (!matches(all, dir)) continue;
    const name = readRootPackageName(await readText(`${dir}/${ROOT_PACKAGE_JSON}`)) ?? posix.basename(dir);
    packages.push({ dir, name, layout: matches(npm, dir) ? 'npm-workspaces' : 'pnpm-workspaces' });
  }
  return { packages, dependencies: [], warnings };
}
