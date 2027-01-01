/**
 * Apply skill overrides to a managed launch (PAN-3942).
 *
 * The launcher runs `pan skills launch-settings` before the harness starts.
 * Claude Code gets `--settings '{"skillOverrides":{...:"off"}}'`; Codex gets
 * `[[skills.config]] enabled = false` blocks in the per-agent config.toml.
 * Both hide skills by name, so every copy of a skill hides.
 *
 * Skill packs (PAN-4334) are mounted, not hidden: the same step builds the
 * content-addressed mount for the enabled pack skills and points the Claude
 * plugin link or the Codex `overdeck-packs` block at it. It reads only the
 * pack cache; it never runs git or touches the network.
 *
 * Deft (PAN-3943): the same step resolves the Deft launch plan, writes the
 * per-launch env file and the marked kill-switch flag, and adds the plan's
 * pointer skills to the hidden list and its CLI deny list to the Claude
 * settings. `../deft/*` loads lazily.
 *
 * A conversation launch (PAN-4486) passes `conversation`: the step rereads that
 * row's skill map and applies it as the narrowest layer, so every relaunch
 * (resume, restart, fork) keeps it. A failed read drops only that layer.
 *
 * The bash the launcher runs is built in `./launcher-lines.ts`, a leaf module,
 * so launcher-generator.ts never reaches this module or the store. The store
 * and project resolution load lazily inside resolveLaunchDisabledSkills.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PackMcpServer } from '../skill-packs/adapters.js';
import type { SageoxLaunch } from '../sageox/launch.js';
import type { MountSelection } from '../skill-packs/mount.js';
import type { PackCatalogEntry } from './catalog.js';
import { resolveLaunchScope, type LaunchSkillContext } from './launch-scope.js';
import type { SkillOverrideLayers } from './resolve.js';
import { claudeAvailableSkillsPath, codexAvailableSkillsPath } from './launcher-lines.js';
import { packsOfSelection } from './launch-record.js';
import { renderUnloadedSkillsBlock, type UnloadedPack } from './unloaded-skills.js';
import { ARG_REWRITING_VARIABLE } from '../windows/git-bash.js';

/** A selected pack's applied MCP servers and whether the operator consented to them (PAN-5165). */
export interface LaunchPackMcp {
  packId: string;
  servers: Record<string, PackMcpServer>;
  consented: boolean;
}


// PAN-5465: the context type and scope resolver live in a leaf module so sageox/launch.ts can use them without an import cycle.
export { resolveLaunchScope, type LaunchSkillContext };

export const CODEX_SKILL_BLOCK_BEGIN = '# overdeck:skill-overrides:begin';
export const CODEX_SKILL_BLOCK_END = '# overdeck:skill-overrides:end';


let conversationWarned = false;

/** The conversation row's skill map; undefined, with one stderr warning, when the row cannot be read (NFR-2). */
async function loadConversationSkillLayer(tmuxSession: string): Promise<SkillOverrideLayers['conversation']> {
  try {
    const { getSupervisedConversationByTmuxSession } = await import('../overdeck/conversations.js');
    return getSupervisedConversationByTmuxSession(tmuxSession)?.skillOverrides ?? undefined;
  } catch {
    if (!conversationWarned) process.stderr.write('[launcher] WARNING: conversation skill overrides not applied\n');
    conversationWarned = true;
    return undefined;
  }
}

/** The stored global/project/issue layers plus the conversation layer when ctx names one. */
export async function loadLaunchLayers(ctx: LaunchSkillContext): Promise<SkillOverrideLayers> {
  const { loadSkillOverrideLayers } = await import('./store.js');
  const [layers, conversation] = await Promise.all([
    loadSkillOverrideLayers(await resolveLaunchScope(ctx)),
    ctx.conversationLayer ?? (ctx.conversation ? loadConversationSkillLayer(ctx.conversation) : undefined),
  ]);
  return conversation ? { ...layers, conversation } : layers;
}

/** PAN-4820: the launch's issue runs on Deft's pipeline. */
async function isDeftPipelineLaunch(ctx: LaunchSkillContext): Promise<boolean> {
  const { issueId } = await resolveLaunchScope(ctx);
  if (!issueId) return false;
  const { readIssuePipeline } = await import('../deft/issue-pipeline.js');
  return (await readIssuePipeline(issueId)) === 'deft';
}

/** Skill names the launch should hide. */
export async function resolveLaunchDisabledSkills(ctx: LaunchSkillContext): Promise<string[]> {
  const { disabledSkillNames } = await import('./resolve.js');
  return disabledSkillNames(await loadLaunchLayers(ctx));
}

/**
 * PAN-7837: an npm package pack at the text installed where the launch runs, when its project confirmed exactly
 * that text; else no pack, with a warning when the pack is on. A pack that is off reads no `node_modules`.
 */
async function confirmedPackagePack(
  pack: PackCatalogEntry,
  layers: SkillOverrideLayers,
  cwd: string,
  scope: { projectKey?: string; issueId?: string },
): Promise<{ pack: PackCatalogEntry | null; warnings: string[] }> {
  const confirmed = pack.confirmed ?? [];
  const { resolvePackToggle } = await import('./resolve.js');
  const on = resolvePackToggle(pack.id, layers).enabled
    || [layers.conversation, layers.global, layers.project, layers.issue].some(map =>
      Object.entries(map ?? {}).some(([id, enabled]) => enabled && id.startsWith(`${pack.id}/`)));
  if (!on) return { pack: confirmed.length > 0 ? pack : null, warnings: [] };
  let hash: string | null = null;
  if (scope.projectKey && confirmed.length > 0) {
    const [{ installedPackageHash, packageRootFor }, { findProject }] = await Promise.all([
      import('../skill-packs/npm-pack.js'),
      import('./issue-file.js'),
    ]);
    const root = await packageRootFor(cwd, (await findProject(scope.projectKey))?.path ?? null);
    // NFR-2: a tree that cannot be read counts as not installed.
    hash = await installedPackageHash(root, pack.url).catch(() => null);
  }
  if (!hash || !confirmed.includes(hash)) {
    const target = scope.issueId ? `--issue ${scope.issueId}` : `--project ${scope.projectKey ?? '<key>'}`;
    return {
      pack: null,
      warnings: [
        `[launcher] WARNING: skill pack ${pack.id} not loaded: its npm packages changed or are not installed; `
          + `review them with pan skills pack update ${pack.id} ${target}`,
      ],
    };
  }
  if (hash === pack.commit) return { pack, warnings: [] };
  const { listPackCatalog } = await import('./catalog.js');
  const entries = await listPackCatalog({ projectKey: scope.projectKey, commits: { [pack.id]: hash } });
  return { pack: entries.find(entry => entry.id === pack.id) ?? null, warnings: [] };
}

/**
 * The pack skills enabled for this launch, from the cached extraction of each
 * pack's trusted commit (a `gstack-runtime` pack's render of it). PD-4: a pack whose commit is not cached is skipped,
 * with a warning when anything in it would have been on.
 *
 * `unloaded` (PAN-6211): for each cached pack this launch may mount, the non-opt-in skills it does not
 * mount, so the "Skills you can load" block can name them. Uncached, excluded and Deft-skipped packs
 * never appear (D-3); opt-in skills never count (D-2).
 */
export async function resolveLaunchPackSelection(
  ctx: LaunchSkillContext,
  exclude: ReadonlySet<string> = new Set(),
): Promise<{ selection: MountSelection; warnings: string[]; mcp: LaunchPackMcp[]; unloaded: UnloadedPack[] }> {
  const [
    { resolvePackSkill, resolvePackToggle },
    { listPackCatalog },
    { packExtractDir, packRenderDir },
    { KNOWN_PACKS },
    { GSTACK_BROWSER_SKILLS },
  ] = await Promise.all([
    import('./resolve.js'),
    import('./catalog.js'),
    import('../skill-packs/sources.js'),
    import('../skill-packs/adapters.js'),
    import('../skill-packs/gstack.js'),
  ]);
  const scope = await resolveLaunchScope(ctx);
  const [layers, packs, deftPipeline] = await Promise.all([
    loadLaunchLayers(ctx),
    listPackCatalog({ projectKey: scope.projectKey }),
    isDeftPipelineLaunch(ctx),
  ]);
  const selection: MountSelection = { packs: [] };
  const warnings: string[] = [];
  const mcp: LaunchPackMcp[] = [];
  const unloaded: UnloadedPack[] = [];
  for (const registered of packs) {
    let pack = registered;
    if (exclude.has(pack.id)) continue;
    // PAN-4820: a Deft-pipeline issue runs Deft's own deposit, never the read-only deft pack.
    if (deftPipeline && pack.id === 'deft') continue;
    if (pack.adapter === 'npm-packages') {
      const found = await confirmedPackagePack(pack, layers, ctx.cwd, scope);
      warnings.push(...found.warnings);
      if (!found.pack) continue;
      pack = found.pack;
    }
    if (!pack.manifest) {
      const perSkillOn = [layers.conversation, layers.global, layers.project, layers.issue].some(map =>
        Object.entries(map ?? {}).some(([id, enabled]) => enabled && id.startsWith(`${pack.id}/`)));
      if (perSkillOn || resolvePackToggle(pack.id, layers).enabled) {
        warnings.push(`[launcher] WARNING: skill pack ${pack.id} not cached; run pan skills pack sync ${pack.id}`);
      }
      continue;
    }
    // PAN-4730 D8: consent recorded but the browser runtime not built; launches never build, so they warn.
    if (pack.browser === 'missing') {
      const browserSkillOn = [layers.conversation, layers.global, layers.project, layers.issue].some(map =>
        Object.entries(map ?? {}).some(([id, enabled]) => enabled && GSTACK_BROWSER_SKILLS.some(name => id === `${pack.id}/${name}`)));
      if (browserSkillOn || resolvePackToggle(pack.id, layers).enabled) {
        warnings.push(`[launcher] WARNING: gstack browser runtime not built; run pan skills pack sync ${pack.id}`);
      }
    }
    const skills = pack.manifest.skills
      .filter(skill => resolvePackSkill(`${pack.id}/${skill.name}`, skill.optIn, layers).enabled)
      .map(skill => ({ name: skill.name, dir: skill.dir, ...(skill.paths ? { paths: [...skill.paths] } : {}), ...(skill.renamed ? { renamed: true as const } : {}) }));
    const mounted = new Set(skills.map(skill => skill.name));
    const missing = pack.manifest.skills
      .filter(skill => !skill.optIn && !mounted.has(skill.name))
      .map(skill => ({ name: skill.name, description: skill.description }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (missing.length > 0) unloaded.push({ id: pack.id, skills: missing });
    if (skills.length > 0) {
      const known = KNOWN_PACKS[pack.id];
      selection.packs.push({
        id: pack.id,
        commit: pack.commit,
        root: pack.adapter === 'gstack-runtime' ? packRenderDir(pack.id, pack.commit) : packExtractDir(pack.id, pack.commit),
        ...(pack.adapter === 'deft-readonly' || pack.adapter === 'gstack-runtime'
          ? { transform: pack.adapter }
          : known?.mountTransform
            ? { transform: known.mountTransform }
            : skills.some(skill => skill.renamed)
              ? { transform: 'skill-name' as const }
              : {}),
        skills,
        ...(known?.pluginRoot ? { pluginRoot: known.pluginRoot } : {}),
        ...(known?.mountExtras?.length ? { extras: [...known.mountExtras] } : {}),
      });
      if (pack.manifest.mcpServers) {
        mcp.push({ packId: pack.id, servers: pack.manifest.mcpServers, consented: pack.mcp === true });
      }
    }
  }
  return { selection, warnings, mcp, unloaded };
}

/** PAN-6211 FR-10: write the available-skills file atomically (temp file, mode 0600, rename). */
export async function writeAvailableSkillsFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, path);
}

/** NFR-4: a failed write of the available-skills file is a warning; it never drops the mounted packs. */
async function writeAvailableSkillsFailOpen(path: string, content: string): Promise<string[]> {
  try {
    await writeAvailableSkillsFile(path, content);
    return [];
  } catch (error) {
    return [`[launcher] WARNING: available skills not written: ${error instanceof Error ? error.message : String(error)}`];
  }
}

/** What a pack step applied: its warnings, and pack id -> mounted skill names for the launch record (PAN-6239). */
export interface AppliedPacks {
  warnings: string[];
  packs: Record<string, string[]>;
}

/**
 * Build the mount and point the Claude plugin link at it (or remove the link), then write the
 * "Skills you can load" block beside the link (PAN-6211).
 * `exclude` drops whole packs (SageOx when its wiring is off, PAN-2444).
 */
export async function applyClaudePacks(ctx: LaunchSkillContext, link: string, exclude?: ReadonlySet<string>): Promise<AppliedPacks> {
  const { buildMount, linkClaudeMount } = await import('../skill-packs/mount.js');
  const { selection, warnings, unloaded } = await resolveLaunchPackSelection(ctx, exclude);
  await linkClaudeMount(link, await buildMount(selection));
  const block = renderUnloadedSkillsBlock(unloaded, { conversation: Boolean(ctx.conversation) });
  return {
    warnings: [...warnings, ...(await writeAvailableSkillsFailOpen(claudeAvailableSkillsPath(link), block))],
    packs: packsOfSelection(selection),
  };
}

/**
 * Build the mount and write the Codex pack block and plugin cache (or remove them), then write the
 * "Skills you can load" block into `$CODEX_HOME` (PAN-6211).
 */
export async function applyCodexPacks(ctx: LaunchSkillContext, codexHome: string, exclude?: ReadonlySet<string>): Promise<AppliedPacks> {
  const { buildMount, writeCodexPackBlock } = await import('../skill-packs/mount.js');
  const { selection, warnings, unloaded } = await resolveLaunchPackSelection(ctx, exclude);
  await writeCodexPackBlock(codexHome, await buildMount(selection));
  const block = renderUnloadedSkillsBlock(unloaded, { conversation: Boolean(ctx.conversation) });
  // The Codex launcher `cat`s its instruction files with no separator, so a non-empty block starts on its own paragraph.
  const content = block ? `\n\n${block}` : '';
  return {
    warnings: [...warnings, ...(await writeAvailableSkillsFailOpen(codexAvailableSkillsPath(codexHome), content))],
    packs: packsOfSelection(selection),
  };
}

/**
 * PAN-2444 / PAN-5465 D-7: the packs a launch must not mount (SageOx when its
 * wiring is off), plus the SageOx resolution the caller also needs. The launch
 * step and the conversation hot apply both call this, so they mount the same packs.
 */
export async function launchPackExclude(
  ctx: LaunchSkillContext,
  harness: 'claude-code' | 'codex',
): Promise<{ exclude: ReadonlySet<string>; sageox: SageoxLaunch }> {
  const { resolveSageoxLaunch, SAGEOX_PACK_ID } = await import('../sageox/launch.js');
  const sageox = await resolveSageoxLaunch(ctx, harness);
  return { exclude: new Set(sageox.active ? [] : [SAGEOX_PACK_ID]), sageox };
}

/** Whether this launch's pack selection mounts any `deft` skill. */
export async function launchMountsDeft(ctx: LaunchSkillContext): Promise<boolean> {
  const { selection } = await resolveLaunchPackSelection(ctx);
  return selection.packs.some(pack => pack.id === 'deft');
}

export interface DeftLaunchResult {
  /** Deposit pointer skills to hide for this launch. */
  hideSkills: string[];
  /** Claude `permissions.deny` entries; always empty for Codex. */
  deny: readonly string[];
  /** `[launcher] deft:` line for stderr; '' when the step did not run. */
  provenance: string;
  warnings: string[];
}

export const EMPTY_DEFT_LAUNCH: DeftLaunchResult = { hideSkills: [], deny: [], provenance: '', warnings: [] };

/** Resolve and apply the Deft launch plan; errors propagate so the caller can fail open. */
export async function applyDeftForLaunch(
  ctx: LaunchSkillContext,
  envFile: string,
  deftSkillsMounted: boolean,
): Promise<DeftLaunchResult> {
  const [{ applyDeftLaunch, DEFT_CLI_DENY, resolveDeftLaunch }, { findRepoRoot }] = await Promise.all([
    import('../deft/launch.js'),
    import('../deft/detect.js'),
  ]);
  const scope = await resolveLaunchScope(ctx);
  const plan = await resolveDeftLaunch({ cwd: ctx.cwd, ...scope, deftSkillsMounted });
  const warnings = await applyDeftLaunch(plan, await findRepoRoot(ctx.cwd), envFile);
  return { hideSkills: plan.hideSkills, deny: plan.denyCli ? DEFT_CLI_DENY : [], provenance: plan.provenance, warnings };
}

/**
 * The `--settings` JSON for Claude Code, or '' when nothing is hidden and
 * `extra` (SageOx env and hooks, PAN-2444; the Deft CLI deny list, PAN-3943;
 * the role's name-only skills and denied tracker servers, PAN-7457) adds nothing.
 * A skill that is both off and name-only is off. One line: the launcher accepts only '' or a single `{...}`
 * object. On Windows it is never '': its `env` undoes the argument rewriting that the launcher switches off
 * for the start of the harness (PAN-8132).
 */
export function claudeSkillSettingsJson(
  disabled: readonly string[],
  extra: {
    env?: Record<string, string>;
    hooks?: Record<string, unknown[]>;
    deny?: readonly string[];
    nameOnly?: readonly string[];
    deniedMcpServers?: ReadonlyArray<{ serverUrl: string }>;
  } = {},
): string {
  const settings: Record<string, unknown> = {};
  const nameOnly = (extra.nameOnly ?? []).filter(name => !disabled.includes(name));
  if (disabled.length + nameOnly.length > 0) {
    settings['skillOverrides'] = Object.fromEntries([
      ...disabled.map(name => [name, 'off']),
      ...nameOnly.map(name => [name, 'name-only']),
    ]);
  }
  const env = process.platform === 'win32' ? { ...extra.env, [ARG_REWRITING_VARIABLE]: '' } : extra.env;
  if (env && Object.keys(env).length > 0) settings['env'] = env;
  if (extra.hooks && Object.keys(extra.hooks).length > 0) settings['hooks'] = extra.hooks;
  if (extra.deny && extra.deny.length > 0) settings['permissions'] = { deny: [...extra.deny] };
  if (extra.deniedMcpServers && extra.deniedMcpServers.length > 0) settings['deniedMcpServers'] = extra.deniedMcpServers;
  return Object.keys(settings).length === 0 ? '' : JSON.stringify(settings);
}

function escapeTomlBasicString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function stripSkillBlock(content: string): string {
  const begin = content.indexOf(CODEX_SKILL_BLOCK_BEGIN);
  if (begin === -1) return content;
  const end = content.indexOf(CODEX_SKILL_BLOCK_END, begin);
  const after = end === -1 ? content.length : end + CODEX_SKILL_BLOCK_END.length;
  return stripSkillBlock(content.slice(0, begin) + content.slice(after));
}

/** Replace the managed skill block in `<codexHome>/config.toml`. Idempotent. */
export async function writeCodexSkillOverrides(codexHome: string, disabled: readonly string[]): Promise<void> {
  const path = join(codexHome, 'config.toml');
  let existing = '';
  try {
    existing = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const base = stripSkillBlock(existing).trimEnd();
  const block = disabled.length === 0 ? '' : [
    CODEX_SKILL_BLOCK_BEGIN,
    ...disabled.flatMap(name => ['[[skills.config]]', `name = "${escapeTomlBasicString(name)}"`, 'enabled = false']),
    CODEX_SKILL_BLOCK_END,
  ].join('\n');
  const next = [base, block].filter(Boolean).join('\n\n');
  await mkdir(codexHome, { recursive: true });
  await writeFile(path, next ? `${next}\n` : '', { mode: 0o600 });
  await chmod(path, 0o600);
}
