/**
 * PAN-5990: the exact files Overdeck wrote into a workspace root when it set
 * the workspace up, for the closed-issue reaper. They are regenerable, so an
 * untracked (or gitignored) copy is not work; every other file under the same
 * folders is. An operator's own skill in `.claude/skills/` is therefore kept.
 *
 * The sources, each the list the writer itself uses:
 * - `.claude/.overdeck-manifest.json`: every file `mergeSkillsIntoWorkspace` /
 *   `mergePanSkillsIntoWorkspace` / `applyProjectTemplateOverlay` placed
 *   (`skills-merge.ts`). A file whose hash no longer matches was edited, and
 *   counts as work.
 * - `OVERDECK_WORKSPACE_SYNC_EXCLUDE_PATTERNS`: the exact `.claude/` files the
 *   sync writes (settings, `mcp.json`, the manifest, the caveman variant).
 * - `.overdeck/written-files.json` (PAN-6006, `written-files-record.ts`): the
 *   hash of each file setup wrote from the project's `workspace` config, which
 *   is the rendered `*.template` targets of `workspace.agent` (`.mcp.json`,
 *   …), every file under its `copy_dirs` (`create.ts`,
 *   `copyProjectTemplateDirs`) and `<workspace>/.env` when
 *   `workspace.env.template` renders it. A file whose hash no longer matches
 *   was edited, and counts as work. The record only narrows the paths the
 *   config names: an entry for any other path exempts nothing. A workspace
 *   set up before PAN-6006 has no record: there the same files are recognised
 *   by path alone, as before.
 * - `.hume-config` when it holds exactly the two lines `create.ts` writes. The
 *   content, not the config, decides: a project may drop `hume` later.
 * - `.claude/skills/<rel>` identical to `skills/<rel>`: `pan sync` run in a
 *   checkout that keeps a top-level `skills/` mirrors it (`mirrorProjectSkills`
 *   in `sync.ts`, whose manifest lives outside the checkout).
 */
import type { Dirent } from 'node:fs';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isHarnessNativeTarget } from '../context-layers/native-instructions.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { OVERDECK_WORKSPACE_SYNC_EXCLUDE_PATTERNS } from '../workspace-sync-paths.js';
import { fileHash as sha256, readWrittenFilesRecord, recordWrittenFiles } from './written-files-record.js';

const MANIFEST_PATH = '.claude/.overdeck-manifest.json';
const HUME_CONFIG_PATH = '.hume-config';
const GENERATED_HUME_CONFIG = /^HUME_CONFIG_ID=([^\s=]+)\nVITE_HUME_CONFIG_ID=\1\n$/;
/** Bound on the template and `skills/` walks; each is a handful of files. */
const MAX_TEMPLATE_FILES = 5_000;
const MAX_TEMPLATE_DEPTH = 8;

/** The sync's exact `.claude/` files: the exclude patterns that name one file. */
const SYNC_FILES = OVERDECK_WORKSPACE_SYNC_EXCLUDE_PATTERNS
  .filter((pattern) => !pattern.endsWith('/') && !pattern.includes('*'))
  .map((pattern) => pattern.replace(/^\//, ''));

/** Manifest entries whose file on disk still has the hash the sync recorded. */
async function unmodifiedManifestFiles(workspacePath: string): Promise<string[]> {
  let installed: Record<string, { hash?: unknown }>;
  try {
    const raw = JSON.parse(await readFile(join(workspacePath, MANIFEST_PATH), 'utf-8')) as {
      managed_by?: unknown; installed?: unknown;
    };
    if (raw.managed_by !== 'overdeck' || !raw.installed || typeof raw.installed !== 'object') return [];
    installed = raw.installed as Record<string, { hash?: unknown }>;
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const [key, entry] of Object.entries(installed)) {
    if (key.includes('..') || typeof entry?.hash !== 'string') continue;
    const path = `.claude/${key}`;
    if (await sha256(join(workspacePath, path)) === entry.hash) files.push(path);
  }
  return files;
}

/** Every file under `dir`, relative to it (none when it is missing); throws past the bounds. */
async function listFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_TEMPLATE_DEPTH) throw new Error(`${dir} is nested too deeply`);
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(current, entry.name), rel, depth + 1);
      else if (entry.isFile()) files.push(rel);
      if (files.length > MAX_TEMPLATE_FILES) throw new Error(`${dir} holds too many files`);
    }
  };
  await walk(dir, '', 0);
  return files;
}

/** The parts of a project's `workspace` config that make setup write files into the workspace root. */
export interface WorkspaceSetupConfig {
  agent?: { template_dir: string; templates?: Array<{ source: string; target: string }>; copy_dirs?: string[]; symlinks?: string[] };
  env?: { template?: string };
}

/**
 * The paths setup writes into a workspace root from the project's `workspace`
 * config: `.env`, the agent template's rendered targets and its `copy_dirs`
 * files. Throws when the template cannot be walked within its bounds.
 */
export async function workspaceSetupPaths(projectPath: string, workspace: WorkspaceSetupConfig): Promise<string[]> {
  const files: string[] = [];
  if (workspace.env?.template) files.push('.env');

  const agent = workspace.agent;
  if (!agent?.template_dir) return files;
  const templateDir = join(projectPath, agent.template_dir);
  if (!existsSync(templateDir)) return files;

  const templates = agent.templates
    ?? (await readdir(templateDir).catch(() => [] as string[]))
      .filter((source) => source.endsWith('.template'))
      .map((source) => ({ source, target: source.slice(0, -'.template'.length) }));
  for (const { target } of templates) {
    if (!isHarnessNativeTarget(target)) files.push(target.replace(/^\.\//, ''));
  }
  for (const dir of agent.copy_dirs ?? agent.symlinks ?? []) {
    if (isHarnessNativeTarget(dir)) continue;
    const prefix = dir.replace(/^\.\//, '').replace(/\/+$/, '');
    for (const rel of await listFiles(join(templateDir, prefix))) {
      const path = `${prefix}/${rel}`;
      if (!isHarnessNativeTarget(path)) files.push(path);
    }
  }
  return files;
}

/**
 * PAN-6006: record the hash of every file setup just wrote from the project's
 * `workspace` config. `createWorkspace` calls it after the template and
 * `.env` steps. A project that writes none gets no record.
 */
export async function recordWorkspaceSetupFiles(
  workspacePath: string,
  projectPath: string,
  workspace: WorkspaceSetupConfig,
): Promise<void> {
  if (!workspace.agent?.template_dir && !workspace.env?.template) return;
  await recordWrittenFiles(workspacePath, await workspaceSetupPaths(projectPath, workspace));
}

/**
 * The files setup wrote from the project's `workspace` config that are still
 * as written: the paths the config names whose recorded hash matches. The
 * record lives in the workspace, which an agent can write, so it only narrows
 * what the config names and never adds a path. Without a record (a workspace
 * set up before PAN-6006) every path the config names counts.
 */
async function setupWrittenFiles(workspacePath: string, issueId: string): Promise<string[]> {
  const recorded = await readWrittenFilesRecord(workspacePath);
  const project = resolveProjectFromIssueSync(issueId);
  const workspace = project ? getProjectSync(project.projectKey)?.workspace : undefined;
  const named = project && workspace ? await workspaceSetupPaths(project.projectPath, workspace) : [];
  if (recorded === null) return named;
  const files: string[] = [];
  for (const path of named) {
    const hash = recorded[path];
    if (hash !== undefined && await sha256(join(workspacePath, path)) === hash) files.push(path);
  }
  return files;
}

/** `.hume-config` as `create.ts` writes it, or nothing. */
async function generatedHumeConfig(workspacePath: string): Promise<string[]> {
  try {
    const content = await readFile(join(workspacePath, HUME_CONFIG_PATH), 'utf-8');
    return GENERATED_HUME_CONFIG.test(content) ? [HUME_CONFIG_PATH] : [];
  } catch {
    return [];
  }
}

/** `.claude/skills/` files identical to the checkout's own `skills/` source. */
async function mirroredProjectSkills(workspacePath: string): Promise<string[]> {
  const sourceDir = join(workspacePath, 'skills');
  if (!existsSync(sourceDir)) return [];
  const files: string[] = [];
  for (const rel of await listFiles(sourceDir)) {
    const source = await sha256(join(sourceDir, rel));
    if (source !== null && await sha256(join(workspacePath, '.claude', 'skills', rel)) === source) {
      files.push(`.claude/skills/${rel}`);
    }
  }
  return files;
}

/**
 * The paths (relative to the workspace root, `/`-separated) Overdeck wrote
 * there and that are still as written. Throws when a source cannot be read
 * within its bounds; the caller then keeps the workspace.
 */
export async function loadOverdeckWrittenPaths(workspacePath: string, issueId: string): Promise<Set<string>> {
  return new Set([
    ...SYNC_FILES,
    ...await unmodifiedManifestFiles(workspacePath),
    ...await setupWrittenFiles(workspacePath, issueId),
    ...await generatedHumeConfig(workspacePath),
    ...await mirroredProjectSkills(workspacePath),
  ]);
}
