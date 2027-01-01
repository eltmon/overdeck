/**
 * Context layer model (PAN-1201).
 *
 * Three layers of context compose at sync time:
 *
 *   global    — ~/.overdeck/context/global.md  (+ global/{skills,agents}/)
 *               Applies to every harness invocation, everywhere.
 *   project   — <projectRoot>/.overdeck/context/project.md
 *               Applies when CWD is under a registered project. Committed.
 *   workspace — <workspace>/.overdeck/context/workspace.md
 *               Auto-assembled by Overdeck at spawn time. Gitignored.
 *
 * The global layer lives under ~/.overdeck (per-machine). Project and
 * Project and workspace context live outside the permanent state plane under
 * `.overdeck/`. The global and the project layer can also hold a `fleet.yaml`,
 * the fleet policy (PAN-8209), and a `playbooks/` folder (PAN-8214). Reads retain a `.pan/context/` compatibility fallback.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getOverdeckHome } from '../paths.js';

/** The three context layers, outermost to innermost. */
export type ContextLayerKind = 'global' | 'project' | 'workspace';

export const CONTEXT_LAYER_KINDS: readonly ContextLayerKind[] = ['global', 'project', 'workspace'];

/** A context layer's canonical markdown file and its on-disk presence. */
export interface ContextLayer {
  kind: ContextLayerKind;
  /** Absolute path to the layer's canonical markdown file. */
  file: string;
  /** Absolute path to the layer's directory (holds the .md + skills/agents). */
  dir: string;
  exists: boolean;
}

// ─── Path resolution ──────────────────────────────────────────────────────

/** `~/.overdeck/context` — the global layer directory. */
export function globalContextDir(): string {
  return join(getOverdeckHome(), 'context');
}

/** `~/.overdeck/context/global.md` — the global layer's canonical source. */
export function globalContextFile(): string {
  return join(globalContextDir(), 'global.md');
}

/** `~/.overdeck/context/global/skills` — user skills in the global layer. */
export function globalSkillsDir(): string {
  return join(globalContextDir(), 'global', 'skills');
}

/** `~/.overdeck/context/global/agents` — user agents in the global layer. */
export function globalAgentsDir(): string {
  return join(globalContextDir(), 'global', 'agents');
}

/** `<projectRoot>/.overdeck/context` — a registered project's layer directory. */
export function projectContextDir(projectRoot: string): string {
  return join(projectRoot, '.overdeck', 'context');
}

/** `<projectRoot>/.overdeck/context/project.md` — a project's canonical source. */
export function projectContextFile(projectRoot: string): string {
  return join(projectContextDir(projectRoot), 'project.md');
}

export function legacyProjectContextFile(projectRoot: string): string {
  return join(projectRoot, '.pan', 'context', 'project.md');
}

export function resolveProjectContextFile(projectRoot: string): string {
  const canonical = projectContextFile(projectRoot);
  return existsSync(canonical) ? canonical : legacyProjectContextFile(projectRoot);
}

/** `fleet.yaml` beside the global or a project's context source: the fleet policy (PAN-8209, `lib/fleet/policy-compile.ts`). */
export function fleetPolicyFile(projectRoot: string | null): string {
  return join(projectRoot === null ? globalContextDir() : projectContextDir(projectRoot), 'fleet.yaml');
}

/** The ownership table that `lib/fleet/policy-table.ts` writes from it for launch context. Null is the operator's. */
export function fleetPolicyTableFile(projectKey: string | null): string {
  return join(globalContextDir(), 'fleet-policy', projectKey === null ? 'operator.md' : `project-${encodeURIComponent(projectKey)}.md`);
}

/** `playbooks/` beside the global or a project's context source, one YAML file each (PAN-8214, `lib/fleet/playbooks-parse.ts`). */
export function fleetPlaybooksDir(projectRoot: string | null): string {
  return join(projectRoot === null ? globalContextDir() : projectContextDir(projectRoot), 'playbooks');
}

/** The list that `lib/fleet/playbooks-table.ts` writes from them for launch context. Null is the operator's. */
export function fleetPlaybooksTableFile(projectKey: string | null): string {
  return join(globalContextDir(), 'fleet-playbooks', projectKey === null ? 'operator.md' : `project-${encodeURIComponent(projectKey)}.md`);
}

/** `<workspace>/.overdeck/context` — a workspace's layer directory. */
export function workspaceContextDir(workspacePath: string): string {
  return join(workspacePath, '.overdeck', 'context');
}

/** `<workspace>/.pan/context/workspace.md` — the auto-assembled bundle. */
export function workspaceContextFile(workspacePath: string): string {
  return join(workspaceContextDir(workspacePath), 'workspace.md');
}

export function legacyWorkspaceContextFile(workspacePath: string): string {
  return join(workspacePath, '.pan', 'context', 'workspace.md');
}

export function resolveWorkspaceContextFile(workspacePath: string): string {
  const canonical = workspaceContextFile(workspacePath);
  return existsSync(canonical) ? canonical : legacyWorkspaceContextFile(workspacePath);
}

/** `~/.overdeck/context/pi-global.md` — the rendered global layer for Pi. */
export function piGlobalContextFile(): string {
  return join(getOverdeckHome(), 'context', 'pi-global.md');
}

/** `~/.overdeck/context/claude-global.md` — launch-time global context for managed Claude sessions. */
export function claudeGlobalContextFile(): string {
  return join(getOverdeckHome(), 'context', 'claude-global.md');
}

/** `~/.overdeck/context/codex-global.md` — the rendered global layer for Codex. */
export function codexGlobalContextFile(): string {
  return join(getOverdeckHome(), 'context', 'codex-global.md');
}

// ─── Starter templates ────────────────────────────────────────────────────

/** Seeded into `global.md` by `pan install` / first `pan sync`. */
export const GLOBAL_STARTER = `# Per-Machine Context (this machine only)

This file is **per-machine** — it lives at \`~/.overdeck/context/global.md\`
on the disk in front of you. Nothing syncs it to your other machines.

For content you want on **every** machine — engineering rules, coding
standards, behavioral guidelines — add a **bundled rule**:
\`sync-sources/rules/<name>.md\` in the overdeck repo with
\`scope: universal\` (or \`scope: dev\` for Overdeck-developer-only rules).
It will ship with every \`pan install\` / \`pan sync\`. "Bundled rule",
"global layer" (this file), "project layer", and "workspace layer" are the
canonical placement terms — see the context-nomenclature bundled rule.

This file should be empty unless you have **genuinely machine-specific**
quirks to record (e.g. "this laptop's GPU is an RTX 3090", "/data is
mounted at /mnt/foo here"). Most machines should leave it untouched.

## Harness-specific blocks

If you do add content, you can target a single harness with Mustache-style
blocks — an opening \`harness:claude\` (or \`harness:pi\`) tag and a matching
closing tag, each wrapped in double curly braces. Anything outside a block
applies to every harness. See \`docs/CONTEXT-LAYERS.md\` for the exact syntax
and examples (not shown inline here — the renderer would strip live tags from
this very file).
`;

/** Seeded into a project's `project.md` when it is registered. */
export const PROJECT_STARTER = `# Project Context

Context for this project specifically. \`pan sync\` renders it into the
project's CLAUDE.md (and equivalents) when CWD is under this project.

This file is committed to the repo; \`workspace.md\` is not.
`;

// ─── Layer introspection ──────────────────────────────────────────────────

/** Describe the global layer's on-disk state. */
export function globalLayer(): ContextLayer {
  const file = globalContextFile();
  return { kind: 'global', file, dir: globalContextDir(), exists: existsSync(file) };
}

/** Describe a project layer's on-disk state. */
export function projectLayer(projectRoot: string): ContextLayer {
  const file = resolveProjectContextFile(projectRoot);
  return { kind: 'project', file, dir: dirname(file), exists: existsSync(file) };
}

/** Describe a workspace layer's on-disk state. */
export function workspaceLayer(workspacePath: string): ContextLayer {
  const file = resolveWorkspaceContextFile(workspacePath);
  return {
    kind: 'workspace',
    file,
    dir: dirname(file),
    exists: existsSync(file),
  };
}

/**
 * Ensure the global layer exists, seeding `global.md` with a starter when
 * absent. Idempotent — never overwrites existing content. Returns true when
 * a file was created.
 */
export function ensureGlobalLayer(): boolean {
  const file = globalContextFile();
  if (existsSync(file)) return false;
  mkdirSync(globalContextDir(), { recursive: true });
  writeFileSync(file, GLOBAL_STARTER, 'utf-8');
  return true;
}

/**
 * Ensure a project's layer dir exists with a stub `project.md`. Idempotent.
 * Returns true when a file was created. Called by `pan projects add`.
 */
export function ensureProjectLayer(projectRoot: string): boolean {
  const file = projectContextFile(projectRoot);
  if (existsSync(file)) return false;
  mkdirSync(projectContextDir(projectRoot), { recursive: true });
  writeFileSync(file, PROJECT_STARTER, 'utf-8');
  return true;
}

/** Read a layer's canonical markdown, or '' when the file does not exist. */
export function readLayerContent(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
}
