/**
 * `pan skills` — list skills with their effective on/off state and set
 * per-level overrides (PAN-3942).
 *
 *   pan skills [list] [--project <key>] [--issue <id>] [--json]
 *   pan skills set <skill> on|off|inherit [--project <key> | --issue <id>]
 *   pan skills set --pack <id> on|off|inherit [--project <key> | --issue <id>]   (PAN-4334; <skill> may be <pack>/<skill>)
 *   pan skills set --group <name> on|off|inherit [--project <key> | --issue <id>]   (PAN-5464; every pack of a pack group)
 *   pan skills launch-settings --harness <h> --cwd <dir> [--issue <id>] [--conversation <tmuxSession>] [--codex-home <dir>] [--plugin-link <path>] [--launch-record <path>] [--role <role>]   (hidden; launchers)
 *   pan skills pack add <id> [url] [--ref <ref>] [--adapter plain|claude-plugin|deft-readonly|gstack-runtime] [--browser] [--yes]      (PAN-4334; known packs default url/ref, PAN-4728)
 *   pan skills packages [--project <key> | --issue <id>] [--json]   (PAN-7837; skills that come with npm packages, ./skills-packages.ts)
 *   pan skills pack add <tanstack | npm:<name>> | update <id> [--project <key> | --issue <id>] [--yes]   (PAN-7837)
 *   pan skills pack add --group <name> [--yes]   (PAN-5464; adds each pack of a pack group in order)
 *   pan skills pack update <id> [--ref <ref>] [--yes]
 *   pan skills pack browser <id> [on|off] [--yes]   (PAN-4730; gstack's browser runtime, second consent; ./skills-pack-browser.ts)
 *   pan skills pack list [--json] [--offline] | remove <id> | sync [id] | gc [--max-age-days <n>]
 *   pan skills pack sageox status [--project <key>] [--json] | upload on|off --project <key>   (PAN-2444)
 *   pan skills pack sageox link --project <key> [--team <team>] | commit --project <key>   (PAN-4852; ./skills-sageox.ts)
 *   pan skills deft status|enable|disable …   (PAN-3943; ./skills-deft.ts)
 *
 * `src/cli/index.ts` imports this module at startup to register the verbs, so
 * it imports only Commander types, chalk, and the lightweight exit door
 * (`../exit.js`, PAN-6907) statically. The override logic loads inside each handler.
 */
import chalk from 'chalk';
import type { Command } from 'commander';
import type { DeftLaunchResult, LaunchSkillContext } from '../../lib/skill-overrides/launch.js';
import type { RoleLaunchSettings } from '../../lib/skill-overrides/role-launch.js';
import type { SkillsAddOptions } from './skills-add.js';
import { registerSkillsDeftCommands } from './skills-deft.js';
import { registerSkillsSageoxCommands } from './skills-sageox.js';
import { exitCli } from '../exit.js';

interface ListOptions { project?: string; issue?: string; json?: boolean }
interface SetOptions { project?: string; issue?: string; pack?: string; group?: string }
interface LaunchSettingsOptions {
  harness: string;
  cwd: string;
  issue?: string;
  conversation?: string;
  codexHome?: string;
  pluginLink?: string;
  /** PAN-6239: the per-launch record of the skills this launch applied. */
  launchRecord?: string;
  /** PAN-7457: the pipeline role whose skills and MCP servers apply (claude-code). */
  role?: string;
}
interface PackAddOptions { ref?: string; adapter?: string; yes?: boolean; browser?: boolean; group?: string; project?: string; issue?: string }
interface PackBrowserOptions { yes?: boolean }
interface PackUpdateOptions { ref?: string; yes?: boolean; project?: string; issue?: string }
interface PackListOptions { json?: boolean; offline?: boolean }
interface PackGcOptions { maxAgeDays?: string }
interface SageoxStatusOptions { project?: string; json?: boolean }
interface SageoxUploadOptions { project: string }

type PackPreview = import('../../lib/skill-packs/sources.js').PackPreview;
type PreviewFacts = { author: string | null; disclosure: string | undefined; harnesses: readonly string[] };
type NotAppliedLabels = (capabilities: PackPreview['manifest']['capabilities']) => string[];
type PackAdapterId = import('../../lib/skill-packs/adapters.js').PackAdapterId;
/** PackAddOptions once skillsPackAddCommand has validated `--adapter`. */
type AddOneOptions = Omit<PackAddOptions, 'adapter'> & { adapter?: PackAdapterId };

const STATES = { on: true, off: false, inherit: null } as const;
const SET_USAGE =
  'usage: pan skills set <skill> on|off|inherit | pan skills set --pack <id>|--group <name> on|off|inherit [--project <key> | --issue <id>]';

async function failOnOverrideError(error: unknown): Promise<never> {
  const { SkillOverrideError } = await import('../../lib/skill-overrides/store.js');
  if (error instanceof SkillOverrideError) {
    console.error(chalk.red(error.message));
    return exitCli(1);
  }
  throw error;
}

export async function skillsListCommand(options: ListOptions): Promise<void> {
  const { listSkillStates } = await import('../../lib/skill-overrides/store.js');
  let result;
  try {
    result = await listSkillStates({ projectKey: options.project, issueId: options.issue });
  } catch (error) {
    return failOnOverrideError(error);
  }

  if (options.json) {
    console.log(JSON.stringify(result.skills, null, 2));
    return;
  }

  const context = [result.project && `project ${result.project}`, result.issue && `issue ${result.issue}`].filter(Boolean).join(', ');
  console.log(chalk.bold(`\nSkills (${result.skills.length})${context ? ` for ${context}` : ''}\n`));
  if (result.skills.length === 0) {
    console.log(chalk.yellow('No skills found. Run "pan sync" to install them.'));
  } else {
    const nameWidth = Math.max(4, ...result.skills.map(skill => skill.name.length));
    console.log(chalk.dim(`${'NAME'.padEnd(nameWidth)}  STATE  ${'SOURCE'.padEnd(7)}  DESCRIPTION`));
    for (const skill of result.skills) {
      const state = skill.enabled ? 'on ' : 'off';
      console.log(`${skill.name.padEnd(nameWidth)}  ${state}    ${skill.source.padEnd(7)}  ${chalk.dim(skill.description)}`);
    }
  }
  const { starterJobsWithSkill } = await import('../../lib/managed-bots/starter-jobs.js');
  const forBots = result.skills.map(({ name }) => ({ name, jobs: starterJobsWithSkill(name) })).filter(({ jobs }) => jobs.length > 0);
  if (forBots.length > 0) {
    console.log(chalk.bold('\nFor the starter jobs of managed bots\n'));
    for (const { name, jobs } of forBots) console.log(`${name}  ${chalk.dim(jobs.join(', '))}`);
  }
  const packs = result.packs ?? [];
  if (packs.length > 0) {
    console.log(chalk.bold(`\nSkill packs (${packs.length})\n`));
    const width = Math.max(4, ...packs.flatMap(pack => [pack.id.length, ...pack.skills.map(skill => skill.id.length + 2)]));
    for (const pack of packs) {
      const cached = pack.cached ? '' : chalk.yellow(`  not cached; run pan skills pack sync ${pack.id}`);
      console.log(`${chalk.bold(pack.id.padEnd(width))}  ${pack.enabled ? 'on ' : 'off'}    ${pack.source}${cached}`);
      for (const skill of pack.skills) {
        console.log(`  ${skill.id.padEnd(width - 2)}  ${skill.enabled ? 'on ' : 'off'}    ${skill.source}${skill.optIn ? chalk.dim('  opt-in') : ''}`);
      }
    }
  }
  console.log(chalk.dim('\nChanges apply to Claude Code and Codex agents at their next launch.'));
}

/** Member pack ids of a group, exiting 1 on an unknown group. */
async function groupMembers(group: string): Promise<readonly string[]> {
  const { resolvePackGroup, PackGroupError } = await import('../../lib/skill-packs/groups.js');
  try {
    return await resolvePackGroup(group);
  } catch (error) {
    if (!(error instanceof PackGroupError)) throw error;
    console.error(chalk.red(error.message));
    return exitCli(1);
  }
}

/** PAN-5464 D-11: a group sets nothing unless every member pack is registered. */
async function registeredGroupMembers(group: string): Promise<readonly string[]> {
  const members = await groupMembers(group);
  const { listPacks } = await import('../../lib/skill-packs/sources.js');
  const registered = new Set((await listPacks()).map(entry => entry.id));
  const missing = members.filter(id => !registered.has(id));
  if (missing.length > 0) {
    for (const id of missing) console.error(chalk.red(`pack ${id} is not added; run pan skills pack add --group ${group}`));
    return exitCli(1);
  }
  return members;
}

export async function skillsSetCommand(args: string[], options: SetOptions): Promise<void> {
  if (options.pack && options.group) {
    console.error(chalk.red('use either --pack or --group, not both'));
    return exitCli(1);
  }
  // PD-9: with --pack or --group exactly one positional (the state); without them, skill and state.
  if (args.length !== (options.pack || options.group ? 1 : 2)) {
    console.error(chalk.red(SET_USAGE));
    return exitCli(1);
  }
  const state = args[args.length - 1] as string;
  if (!Object.prototype.hasOwnProperty.call(STATES, state)) {
    console.error(chalk.red('state must be on, off, or inherit'));
    return exitCli(1);
  }
  if (options.project && options.issue) {
    console.error(chalk.red('use either --project or --issue, not both'));
    return exitCli(1);
  }
  const targets: Array<{ pack: string } | { skill: string }> = options.group
    ? (await registeredGroupMembers(options.group)).map(pack => ({ pack }))
    : [options.pack ? { pack: options.pack } : { skill: args[0] as string }];
  for (const target of targets) await setOne(target, state, options);
}

async function setOne(target: { pack: string } | { skill: string }, state: string, options: SetOptions): Promise<void> {
  const enabled = STATES[state as keyof typeof STATES];
  const { setSkillOverride } = await import('../../lib/skill-overrides/store.js');
  const issueId = options.issue?.toUpperCase();
  const update = options.project
    ? { level: 'project' as const, ...target, enabled, projectKey: options.project }
    : issueId
      ? { level: 'issue' as const, ...target, enabled, issueId }
      : { level: 'global' as const, ...target, enabled };

  let result;
  try {
    result = await setSkillOverride(update);
  } catch (error) {
    return failOnOverrideError(error);
  }

  const where = update.level === 'global' ? 'global' : update.level === 'project' ? `project ${options.project}` : `issue ${issueId}`;
  // Global is two-state. Native skills: "on" and "inherit" both clear the key.
  // Packs: "off" and "inherit" both clear it. Pack skills show the chosen state.
  let shown = state;
  if ('pack' in target) {
    if (update.level === 'global') shown = enabled === true ? 'on' : 'off (default)';
  } else if (update.level === 'global' && !target.skill.includes('/') && enabled !== false) {
    shown = 'on (default)';
  }
  const label = 'pack' in target ? `${target.pack} (pack)` : target.skill;
  let outcome = '';
  if (result.committed) {
    const push = result.pushed ? 'pushed' : `push pending: ${result.reason ?? 'unknown'}`;
    outcome = ` (committed ${result.sha?.slice(0, 7) ?? ''}, ${push})`;
  }
  console.log(`${label}: ${shown} at ${where}${outcome}`);
  if (!result.committed && result.reason && result.reason !== 'nothing to commit') console.error(chalk.yellow(result.reason));
}

export async function skillsLaunchSettingsCommand(options: LaunchSettingsOptions): Promise<void> {
  if (options.harness !== 'claude-code' && options.harness !== 'codex') {
    console.error(`unsupported harness: ${options.harness}`);
    return exitCli(2);
  }
  if (options.harness === 'codex' && !options.codexHome) {
    console.error('--codex-home is required for --harness codex');
    return exitCli(1);
  }
  const [
    launch,
    { dirname, join },
    { resolveSemgrepLaunchSettings, mergeClaudeHookMaps },
    { claudeAvailableSkillsPath, codexAvailableSkillsPath },
  ] = await Promise.all([
    import('../../lib/skill-overrides/launch.js'),
    import('node:path'),
    import('../../lib/semgrep/in-session.js'),
    import('../../lib/skill-overrides/launcher-lines.js'),
  ]);
  const ctx = { cwd: options.cwd, issueId: options.issue, conversation: options.conversation };
  const disabled = await launch.resolveLaunchDisabledSkills(ctx);
  // PAN-2444: SageOx wiring fails closed; when it is off, its skills are not mounted either.
  const { exclude, sageox } = await launch.launchPackExclude(ctx, options.harness);
  for (const warning of sageox.warnings) console.error(warning);
  const semgrep = await resolveSemgrepLaunchSettings({ harness: options.harness, conversation: options.conversation });
  if (options.harness === 'claude-code') {
    const link = options.pluginLink;
    // A Claude launch without a launch key (no plugin link) runs no Deft step.
    const deft = link
      ? await applyDeftFailOpen(join(dirname(link), 'deft.env'), async envFile =>
        launch.applyDeftForLaunch(ctx, envFile, await launch.launchMountsDeft(ctx)))
      : launch.EMPTY_DEFT_LAUNCH;
    const hidden = mergeSkillNames(disabled, deft.hideSkills, semgrep.hideSkill ? ['semgrep'] : []);
    const json = launch.claudeSkillSettingsJson(hidden, {
      ...sageox.settings,
      hooks: mergeClaudeHookMaps(sageox.settings?.hooks, semgrep.claudeHooks),
      deny: deft.deny,
      ...(await resolveRoleSettingsFailOpen(ctx, options.role, hidden)),
    });
    let packs: Record<string, string[]> = {};
    if (link) {
      // Fail open (NFR-1): a pack error drops the packs, never the launch or the settings JSON.
      packs = await applyPacksFailOpen(() => launch.applyClaudePacks(ctx, link, exclude), async () => {
        // PAN-6211 FR-10: a failed pack step leaves the "Skills you can load" file empty.
        await launch.writeAvailableSkillsFile(claudeAvailableSkillsPath(link), '').catch(() => undefined);
        const { linkClaudeMount } = await import('../../lib/skill-packs/mount.js');
        await linkClaudeMount(link, null);
      });
    }
    // PAN-6239: the record goes to its file before stdout, and never to stdout.
    await writeLaunchRecordFailOpen(options.launchRecord, 'claude-code', disabled, hidden, deft.hideSkills, semgrep.hideSkill, packs);
    // Stdout carries only the settings JSON; the launcher parses it.
    if (json) process.stdout.write(`${json}\n`);
    return;
  }
  const codexHome = options.codexHome as string;
  const deft = await applyDeftFailOpen(join(codexHome, 'overdeck-deft.env'), async envFile =>
    launch.applyDeftForLaunch(ctx, envFile, await launch.launchMountsDeft(ctx)));
  const hidden = mergeSkillNames(disabled, deft.hideSkills, semgrep.hideSkill ? ['semgrep'] : []);
  await launch.writeCodexSkillOverrides(codexHome, hidden);
  const packs = await applyPacksFailOpen(() => launch.applyCodexPacks(ctx, codexHome, exclude), async () => {
    await launch.writeAvailableSkillsFile(codexAvailableSkillsPath(codexHome), '').catch(() => undefined);
    const { writeCodexPackBlock } = await import('../../lib/skill-packs/mount.js');
    await writeCodexPackBlock(codexHome, null);
  });
  await writeLaunchRecordFailOpen(options.launchRecord, 'codex', disabled, hidden, deft.hideSkills, semgrep.hideSkill, packs);
  // PAN-4852 AD-23/AD-24: pre-trusted SageOx hooks, written last so the trust block ends config.toml. Fail open.
  try {
    const hooks = await import('../../lib/sageox/codex-hooks.js');
    if (sageox.active && sageox.settings && sageox.bin) await hooks.writeSageoxCodexHooks(codexHome, sageox.settings.env, sageox.bin);
    else await hooks.removeSageoxCodexHooks(codexHome);
  } catch (error) {
    console.error(`[launcher] WARNING: SageOx hooks not applied: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function mergeSkillNames(disabled: readonly string[], hidden: readonly string[], extraHidden: readonly string[] = []): string[] {
  return [...new Set([...disabled, ...hidden, ...extraHidden])];
}

/** PAN-7457: no role settings for an unknown role, or when they cannot be resolved (one warning). */
async function resolveRoleSettingsFailOpen(
  ctx: LaunchSkillContext,
  role: string | undefined,
  hidden: readonly string[],
): Promise<Partial<RoleLaunchSettings>> {
  try {
    const { launchPipelineRole } = await import('../../lib/skill-overrides/role-profile.js');
    const pipelineRole = launchPipelineRole({ role });
    if (!pipelineRole) return {};
    const { resolveRoleLaunchSettings } = await import('../../lib/skill-overrides/role-launch.js');
    return await resolveRoleLaunchSettings(ctx, pipelineRole, hidden);
  } catch (error) {
    console.error(`[launcher] WARNING: role launch settings not applied: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

/** NFR-2: a Deft error removes the env file and leaves the launch as it would be without Deft. */
async function applyDeftFailOpen(
  envFile: string,
  apply: (envFile: string) => Promise<DeftLaunchResult>,
): Promise<DeftLaunchResult> {
  try {
    const result = await apply(envFile);
    for (const warning of result.warnings) console.error(warning);
    if (result.provenance) console.error(result.provenance);
    return result;
  } catch (error) {
    console.error(`[launcher] WARNING: deft integration not applied: ${error instanceof Error ? error.message : String(error)}`);
    const { rm } = await import('node:fs/promises');
    await rm(envFile, { force: true }).catch(() => undefined);
    return { hideSkills: [], deny: [], provenance: '', warnings: [] };
  }
}

/** Returns the mounted packs, or `{}` when the pack step failed open. */
async function applyPacksFailOpen(
  apply: () => Promise<{ warnings: string[]; packs: Record<string, string[]> }>,
  clear: () => Promise<void>,
): Promise<Record<string, string[]>> {
  try {
    const result = await apply();
    for (const warning of result.warnings) console.error(warning);
    return result.packs;
  } catch (error) {
    console.error(`[launcher] WARNING: skill packs not applied: ${error instanceof Error ? error.message : String(error)}`);
    await clear().catch(() => undefined);
    return {};
  }
}

/**
 * PAN-6239 NFR-3: a failed record write prints one warning; it never fails the launch or touches stdout.
 * `hiddenBy` names only what Deft or Semgrep hid on its own: a name an override also turned off stays an override.
 */
async function writeLaunchRecordFailOpen(
  path: string | undefined,
  harness: 'claude-code' | 'codex',
  overrideHidden: readonly string[],
  hidden: readonly string[],
  deftHidden: readonly string[],
  semgrepHidden: boolean,
  packs: Record<string, string[]>,
): Promise<void> {
  if (!path) return;
  try {
    const { writeLaunchRecord } = await import('../../lib/skill-overrides/launch-record.js');
    const hiddenBy: Record<string, 'deft' | 'semgrep'> = {};
    const byOverride = new Set(overrideHidden);
    for (const name of deftHidden) if (!byOverride.has(name)) hiddenBy[name] = 'deft';
    if (semgrepHidden && !byOverride.has('semgrep')) hiddenBy['semgrep'] = 'semgrep';
    await writeLaunchRecord(path, {
      version: 1,
      harness,
      launchedAt: new Date().toISOString(),
      hidden: [...hidden].sort(),
      hiddenBy,
      packs,
      pendingPacks: null,
    });
  } catch (error) {
    console.error(`[launcher] WARNING: launch record not written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── pan skills pack (PAN-4334) ──────────────────────────────────────────

async function failOnPackError(error: unknown): Promise<never> {
  const { PackSourceError } = await import('../../lib/skill-packs/sources.js');
  if (error instanceof PackSourceError) {
    console.error(chalk.red(error.message));
    return exitCli(1);
  }
  throw error;
}

const short = (commit: string): string => commit.slice(0, 7);
const listOrNone = (items: readonly string[]): string => (items.length > 0 ? items.join(', ') : 'none');

function printPackPreview(preview: PackPreview, notAppliedLabels: NotAppliedLabels, { author, disclosure, harnesses }: PreviewFacts): void {
  const { manifest } = preview;
  const optIn = manifest.skills.filter(skill => skill.optIn).map(skill => skill.name);
  const executables = manifest.capabilities.executables;
  // A runtime pack (gstack) runs its scripts, so consent lists every one of them (PAN-4727 D5).
  const runtime = manifest.capabilities.runtime === true;
  const rows: Array<[string, string]> = [
    ['Source', `${preview.url} @ ${preview.ref} (${short(preview.commit)})`],
    ...(preview.pluginRoot ? ([['Root', preview.pluginRoot]] as Array<[string, string]>) : []),
    ['Adapter', preview.adapter],
    ...(author ? ([['Maker', author]] as Array<[string, string]>) : []),
    ['License', manifest.license ?? 'unknown'],
    ['Works in', `${harnesses.join(', ')}. Other harnesses load no packs.`],
    ['Skills', `${manifest.skills.length}${optIn.length > 0 ? ` (${optIn.length} opt-in: ${optIn.join(', ')})` : ''}`],
  ];
  if (preview.packages) {
    // PAN-7837: which installed packages the text comes from, and what the project has but this pack does not load.
    const { loaded, broughtAlong, withoutSkills, refused } = preview.packages;
    const section = (label: string, lines: string[]): void => lines.forEach((line, i) => rows.push([i === 0 ? label : '', line]));
    section('Packages', loaded.map(pkg => `${pkg.name} ${pkg.version ?? ''} (${pkg.license ?? 'no licence stated'}): ${pkg.skills.join(', ')}`));
    section('Not loaded', broughtAlong.map(pkg => `${pkg.name} ${pkg.version ?? ''} (has skills; your project does not name it)`));
    section('No skills', withoutSkills.map(pkg => `${pkg.name} ${pkg.version ?? ''} (ships no skills)`));
    section('Not read', refused.map(pkg => `${pkg.name}: ${pkg.reason}`));
  }
  if (manifest.excluded?.length) {
    rows.push(['Not mounted', `${manifest.excluded.length}: ${manifest.excluded.map(skill => `${skill.name} (${skill.reason})`).join('; ')}`]);
  }
  if (runtime) {
    // The browser-runtime preview (PAN-4730) renders nothing, so it has no render command; its own Runs row follows.
    if (preview.runtime) rows.push(['Runs', preview.runtime.command.join(' ')]);
    rows.push(['Executables', `${executables.length} files the mounted skills can run:`]);
  } else {
    rows.push(['Executables', executables.length > 3 ? `${executables.slice(0, 3).join(', ')}, …` : listOrNone(executables)]);
  }
  if (manifest.mcpServers) {
    rows.push(['MCP servers', Object.entries(manifest.mcpServers).map(([n, s]) => `${n} (${s.url})`).join(', ')]);
  }
  if (manifest.playbooks) rows.push(['Playbooks', manifest.playbooks.join(', ')]);
  rows.push(['Not applied', listOrNone(notAppliedLabels(manifest.capabilities))]);
  if (disclosure) rows.push(['Disclosure', disclosure]);
  if (runtime) rows.push(['Requires', listOrNone(manifest.capabilities.requiresCli)]);
  if (preview.diff && preview.previousCommit) {
    rows.push(
      ['Previous', short(preview.previousCommit)],
      ['Added', listOrNone(preview.diff.added)],
      ['Removed', listOrNone(preview.diff.removed)],
      ['Changed', listOrNone(preview.diff.changed)],
      ['New', listOrNone(preview.diff.newCapabilities)],
    );
  }
  if (preview.oxBuild) {
    // PAN-4852 AD-8: the sageox build's commands, the paths it writes and what it downloads, one per line.
    const section = (label: string, lines: string[]): void =>
      (lines.length > 0 ? lines : ['none']).forEach((line, i) => rows.push([i === 0 ? label : '', line]));
    section('Builds', preview.oxBuild.commands.map(command => command.join(' ')));
    section('Writes', preview.oxBuild.writes);
    section('Downloads', preview.oxBuild.downloads);
  }
  console.log(chalk.bold(`Pack ${preview.id}`));
  for (const [label, value] of rows) console.log(`  ${label.padEnd(12)} ${value}`);
  if (runtime) for (const file of executables) console.log(`${' '.repeat(16)}${file}`);
}

/** PD-10: `--yes` trusts; a TTY asks; anything else writes nothing. */
async function packConfirm(
  yes: boolean | undefined,
  note?: string,
  question = 'Trust this commit? [y/N] ',
): Promise<(preview: PackPreview) => Promise<boolean>> {
  const [{ KNOWN_PACKS, notAppliedLabels }, { PACK_HARNESSES }] = await Promise.all([
    import('../../lib/skill-packs/adapters.js'),
    import('../../lib/skill-packs/known.js'),
  ]);
  return async preview => {
    const known = KNOWN_PACKS[preview.id];
    printPackPreview(preview, notAppliedLabels, { author: known?.author ?? null, disclosure: known?.disclosure, harnesses: PACK_HARNESSES });
    // PAN-4730 D13: the browser runtime's command, downloads and writes join the preview (add --browser, browser on, update).
    if (preview.browser) (await import('./skills-pack-browser.js')).printBrowserPreview(preview.browser);
    if (note) console.log(note);
    if (yes) return true;
    if (!process.stdin.isTTY) {
      console.log(`Not written: re-run with --yes to trust ${short(preview.commit)}.`);
      return false;
    }
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return /^y(es)?$/i.test((await rl.question(question)).trim());
    } finally {
      rl.close();
    }
  };
}

export async function skillsPackAddCommand(id: string | undefined, url: string | undefined, options: PackAddOptions): Promise<void> {
  if (!id === !options.group) {
    console.error(chalk.red('provide a pack id or --group <name>'));
    return exitCli(1);
  }
  if (options.group && (options.ref !== undefined || options.adapter !== undefined || options.browser)) {
    console.error(chalk.red('--group takes no url, --ref, --adapter or --browser; each pack uses its known defaults'));
    return exitCli(1);
  }
  if (
    options.adapter !== undefined &&
    options.adapter !== 'plain' &&
    options.adapter !== 'claude-plugin' &&
    options.adapter !== 'deft-readonly' &&
    options.adapter !== 'gstack-runtime'
  ) {
    console.error(chalk.red('--adapter must be plain, claude-plugin, deft-readonly, or gstack-runtime'));
    return exitCli(1);
  }
  // The check above narrowed options.adapter to a PackAdapterId.
  const validated: AddOneOptions = { ...options, adapter: options.adapter };
  if (options.group) return addGroupPacks(options.group, validated);
  const packId = id as string;
  const { KnownPackError } = await import('../../lib/skill-packs/known.js');
  let outcome;
  try {
    outcome = await addOnePack(packId, url, validated);
  } catch (error) {
    // A pack add that cannot start (no default url or ref): print it and exit 1.
    if (error instanceof KnownPackError) {
      console.error(chalk.red(error.message));
      return exitCli(1);
    }
    return failOnPackError(error);
  }
  if (outcome === 'declined') return exitCli(1);
  // PAN-4730 D10: the browser runtime is a second, separate consent with its own preview.
  if (options.browser) await skillsPackBrowserCommand(packId, 'on', { yes: options.yes });
}

/** PAN-5464 D-11: add every member in order; a registered member is skipped, and any decline or failure exits 1 at the end. */
async function addGroupPacks(group: string, options: AddOneOptions): Promise<void> {
  const members = await groupMembers(group);
  const { PackSourceError } = await import('../../lib/skill-packs/sources.js');
  let failed = false;
  for (const member of members) {
    try {
      if (await addOnePack(member, undefined, options) === 'declined') failed = true;
    } catch (error) {
      if (error instanceof PackSourceError && error.code === 'exists') {
        console.log(`${member}: already added`);
        continue;
      }
      failed = true;
      console.error(chalk.red(`${member}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  if (failed) return exitCli(1);
}

/** Add one pack; 'declined' when its preview is not trusted. Throws PackSourceError (code 'exists' when registered) and KnownPackError (no default url or ref). */
async function addOnePack(id: string, url: string | undefined, options: AddOneOptions): Promise<'added' | 'declined'> {
  const [{ addPack }, { CORE_SKILLS }, { KNOWN_PACKS }, { knownPackSource }] = await Promise.all([
    import('../../lib/skill-packs/sources.js'),
    import('../../lib/skill-overrides/resolve.js'),
    import('../../lib/skill-packs/adapters.js'),
    import('../../lib/skill-packs/known.js'),
  ]);
  const packages = await (await import('./skills-packages.js')).confirmPackages(url?.startsWith('npm:') ? url : id, options, async (packId, project) =>
    packConfirm(
      options.yes,
      `Confirming lets agents of ${project.key} read this text and enables nothing. Turn it on with: pan skills set --pack ${packId} on --project ${project.key}`,
      'Trust this text? [y/N] ',
    ));
  if (packages) {
    if (packages.outcome === 'unchanged') console.log(`${packages.id}: the installed text is already confirmed for ${packages.project}.`);
    if (packages.outcome === 'written') console.log(`Confirmed ${packages.id} for ${packages.project}.`);
    return packages.outcome === 'declined' ? 'declined' : 'added';
  }
  const known = KNOWN_PACKS[id];
  const { url: resolvedUrl, ref } = knownPackSource(id, { url, ref: options.ref });
  const runtimeNote =
    (options.adapter ?? known?.adapter) === 'gstack-runtime'
      ? '\nTrusting runs the command above once now; skills run the listed scripts when you invoke them.'
      : '';
  const note = `Adding a pack trusts this commit and enables nothing. Turn it on with: pan skills set --pack ${id} on${runtimeNote}`;
  const confirm = await packConfirm(options.yes, note);
  const result = await addPack(
    { id, url: resolvedUrl, ref, ...(options.adapter ? { adapter: options.adapter } : {}), reservedIds: CORE_SKILLS },
    confirm,
  );
  if (!result.written) return 'declined';
  console.log(`Trusted ${id} @ ${short(result.preview.commit)}.`);
  await (await import('./skills-pack-key.js')).offerPackKey(id);
  return 'added';
}

const BROWSER_NOTE = 'Trusting runs the command above once now and downloads the listed packages and Chromium.';

/** `pan skills pack browser <id> [on|off]` (PAN-4730): build or remove a runtime pack's browser runtime. */
export async function skillsPackBrowserCommand(id: string, state: string | undefined, options: PackBrowserOptions): Promise<void> {
  const value = state ?? 'on';
  if (value !== 'on' && value !== 'off') {
    console.error(chalk.red('state must be on or off'));
    return exitCli(1);
  }
  const { enablePackBrowser, disablePackBrowser } = await import('../../lib/skill-packs/sources.js');
  if (value === 'off') {
    let off;
    try {
      off = await disablePackBrowser(id);
    } catch (error) {
      return failOnPackError(error);
    }
    console.log(`Browser runtime for ${id} is off; ${off.renderDir} was rendered again without it and ${off.cacheDir} was removed.`);
    for (const line of await (await import('./skills-pack-browser.js')).daemonLines()) console.log(line);
    return;
  }
  const confirm = await packConfirm(options.yes, BROWSER_NOTE, 'Trust this browser runtime? [y/N] ');
  let result;
  try {
    result = await enablePackBrowser(id, confirm);
  } catch (error) {
    return failOnPackError(error);
  }
  if (result.alreadyOn) {
    console.log(`Browser runtime for ${id} is already on.`);
    return;
  }
  if (!result.written) return exitCli(1);
  console.log(`Browser runtime for ${id} is on. Browser skills mount at the next launch.`);
}

export async function skillsPackUpdateCommand(id: string, options: PackUpdateOptions): Promise<void> {
  const { updatePack } = await import('../../lib/skill-packs/sources.js');
  let asked = false;
  const confirm = await packConfirm(options.yes);
  let result;
  try {
    const packages = await (await import('./skills-packages.js')).confirmPackages(id, options, () =>
      packConfirm(options.yes, undefined, 'Trust this text? [y/N] '));
    if (packages) {
      if (packages.outcome === 'declined') return exitCli(1);
      console.log(packages.outcome === 'written'
        ? `Confirmed ${packages.id} for ${packages.project}.`
        : `${packages.id} is up to date for ${packages.project}.`);
      return;
    }
    result = await updatePack(id, options.ref ? { ref: options.ref } : {}, async preview => {
      asked = true;
      return confirm(preview);
    });
  } catch (error) {
    return failOnPackError(error);
  }
  if (!asked) {
    console.log(`${id} is up to date at ${result.preview.ref} (${short(result.preview.commit)}).`);
    return;
  }
  if (!result.written) return exitCli(1);
  console.log(`Trusted ${id} @ ${short(result.preview.commit)}.`);
}

/** `query` (PAN-7837) searches as the Skills page and `list_skill_packs` do: id, name, maker, alias or skill. */
export async function skillsPackListCommand(query: string | undefined, options: PackListOptions): Promise<void> {
  const [
    { packExtractDir, packUpdateAvailable }, { listPackCatalog }, { notAppliedLabels },
    { listAvailablePacks, formatAvailablePackLines }, { searchAvailablePacks },
  ] = await Promise.all([
    import('../../lib/skill-packs/sources.js'),
    import('../../lib/skill-overrides/catalog.js'),
    import('../../lib/skill-packs/adapters.js'),
    import('../../lib/skill-packs/known.js'),
    import('../../lib/skill-overrides/pack-search.js'),
  ]);
  const text = query?.trim();
  const fullCatalog = await listPackCatalog();
  const listing = text ? searchAvailablePacks(await listAvailablePacks(), fullCatalog, text) : await listAvailablePacks();
  const catalog = text ? fullCatalog.filter(pack => listing.packs.some(found => found.id === pack.id)) : fullCatalog;
  const rows = await Promise.all(catalog.map(async pack => ({
    id: pack.id,
    url: pack.url,
    ref: pack.ref,
    commit: pack.commit,
    adapter: pack.adapter,
    cached: pack.cached,
    // PAN-7837: where a harness that loads no packs reads the skill files.
    path: pack.cached ? packExtractDir(pack.id, pack.commit) : null,
    license: pack.manifest?.license ?? null,
    skills: pack.manifest?.skills.length ?? 0,
    notApplied: pack.manifest ? notAppliedLabels(pack.manifest.capabilities) : [],
    ...(options.offline
      ? {}
      : { updateAvailable: await packUpdateAvailable({ id: pack.id, url: pack.url, ref: pack.ref, commit: pack.commit }) }),
  })));
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(text ? `No added skill pack matches ${text}.` : 'No skill packs added.');
  } else {
    console.log(chalk.bold(`\nSkill packs (${rows.length})\n`));
    for (const row of rows) {
      const update = 'updateAvailable' in row && row.updateAvailable ? `  update available: ${short(row.updateAvailable)}` : '';
      console.log(`${chalk.bold(row.id)}  ${row.url} @ ${row.ref} (${short(row.commit)})${update}`);
      console.log(chalk.dim(
        `  cached ${row.cached ? 'yes' : 'no'} · license ${row.license ?? 'unknown'} · ${row.skills} skills · Not applied: ${listOrNone(row.notApplied)}`,
      ));
    }
  }
  // PAN-5540: known packs not added and group add commands, text output only (--json rows unchanged, D-10).
  console.log('');
  for (const line of formatAvailablePackLines(listing)) console.log(line);
}

/** gstack skills write `.gstack/` and `.gstack-worktrees/` in the projects they run in (PAN-4727 D9); remove never deletes them. */
async function projectGstackDirs(): Promise<string[]> {
  const [{ listProjectsAsync }, { lstat }, { join }] = await Promise.all([
    import('../../lib/projects.js'),
    import('node:fs/promises'),
    import('node:path'),
  ]);
  const dirs: string[] = [];
  for (const { config } of await listProjectsAsync()) {
    if (!config.path) continue;
    for (const name of ['.gstack', '.gstack-worktrees']) {
      const dir = join(config.path, name);
      if (await lstat(dir).then(() => true, () => false)) dirs.push(dir);
    }
  }
  return dirs;
}

export async function skillsPackRemoveCommand(id: string): Promise<void> {
  const [{ removePack, getPack }, { removePackFromMounts }, { listLowerLevelPackOverrides }, { KNOWN_PACKS }] =
    await Promise.all([
      import('../../lib/skill-packs/sources.js'),
      import('../../lib/skill-packs/mount.js'),
      import('../../lib/skill-overrides/store.js'),
      import('../../lib/skill-packs/adapters.js'),
    ]);
  let result;
  let runtimePack = false;
  try {
    // Read before removal: a gstack fork registered under another id still writes project .gstack dirs.
    runtimePack = ((await getPack(id))?.adapter ?? KNOWN_PACKS[id]?.adapter) === 'gstack-runtime';
    result = await removePack(id);
  } catch (error) {
    return failOnPackError(error);
  }
  // Mounts, dangling launch links and Codex caches hold copies of the pack outside its cache (PAN-4727 D8).
  // The sweep lives here because mount.ts imports sources.ts.
  const swept = await removePackFromMounts(id);
  if (!result.removed) {
    console.error(chalk.red(`pack ${id} is not registered`));
    return exitCli(1);
  }
  console.log(
    `Removed pack ${id}, its cache, ${swept.removedMounts.length} mount(s) and ${swept.removedCodexCaches.length} Codex cache(s).`,
  );
  if (result.keptBindings) {
    console.log(`kept SageOx link files in ${result.keptBindings}/ (delete them by hand to forget every project's SageOx link)`);
  }
  if (runtimePack) {
    for (const dir of await projectGstackDirs()) {
      console.log(`Project files gstack skills wrote (not removed): ${dir}  — remove with: rm -rf ${dir}`);
    }
    // PAN-4730 D14: live browse daemons are reported, never killed.
    for (const line of await (await import('./skills-pack-browser.js')).daemonLines()) console.log(line);
  }
  const below = (await listLowerLevelPackOverrides())[id];
  const remaining = below ? below.projects.length + below.issues.length : 0;
  if (remaining > 0) {
    console.log(`${remaining} project or issue toggle(s) for ${id} remain; they do nothing unless ${id} is added again.`);
  }
  if (swept.failures.length > 0) {
    for (const failure of swept.failures) console.error(chalk.red(`Not removed: ${failure}`));
    console.error(chalk.red(`Run pan skills pack remove ${id} again to retry.`));
    return exitCli(1);
  }
}

export async function skillsPackSyncCommand(id: string | undefined): Promise<void> {
  const { listPacks, syncPack } = await import('../../lib/skill-packs/sources.js');
  const packs = await listPacks();
  const ids = id ? [id] : packs.map(entry => entry.id);
  let failed = false;
  for (const packId of ids) {
    try {
      const npm = packs.some(entry => entry.id === packId && entry.adapter === 'npm-packages');
      const { commit } = npm ? await (await import('./skills-packages.js')).syncPackages(packId) : await syncPack(packId);
      console.log(`${packId}: cached ${short(commit)}`);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.error(chalk.red(error.message));
      failed = true;
    }
  }
  if (failed) return exitCli(1);
}

export async function skillsPackGcCommand(options: PackGcOptions): Promise<void> {
  const days = options.maxAgeDays === undefined ? 7 : Number(options.maxAgeDays);
  if (!Number.isFinite(days) || days < 0) {
    console.error(chalk.red('--max-age-days must be a number of days, 0 or more'));
    return exitCli(1);
  }
  const [{ gcMounts, renderRootsUsedBy }, { gcPackRenders }, { readPackRegistry, packsHome }] = await Promise.all([
    import('../../lib/skill-packs/mount.js'),
    import('../../lib/skill-packs/render.js'),
    import('../../lib/skill-packs/sources.js'),
  ]);
  // Strict read first: a config that cannot be read or parsed must never make a registered pack look
  // orphaned, so gc stops before it removes anything.
  const registry = await readPackRegistry();
  if (!registry.readable) {
    console.error(chalk.red('Nothing removed: the global config.yaml could not be read or parsed, so registered packs are unknown.'));
    console.error(chalk.red('Fix config.yaml, then run pan skills pack gc again.'));
    return exitCli(1);
  }
  const maxAgeMs = days * 24 * 60 * 60 * 1000;
  const { removedMounts, removedLinks, referencedMounts } = await gcMounts({ maxAgeMs });
  // A render that a linked mount's skills call into stays, whatever its age.
  const keep = await renderRootsUsedBy(referencedMounts);
  const { removedRenders, removedStates } = await gcPackRenders({
    packsHome: packsHome(),
    registered: registry.packs,
    registryReadable: registry.readable,
    maxAgeMs,
    keep,
  });
  console.log(
    `Removed ${removedMounts.length} mount(s), ${removedLinks.length} dangling launch link(s), ` +
      `${removedRenders.length} stale render(s) and ${removedStates.length} orphaned pack state dir(s).`,
  );
}

// ── pan skills pack sageox (PAN-2444) ───────────────────────────────────

export async function skillsPackSageoxStatusCommand(options: SageoxStatusOptions): Promise<void> {
  const [{ listSageoxUploads }, { readSageoxLinkState }, { loadSkillOverrideLayers }, { resolvePackToggle }, { getPack }] = await Promise.all([
    import('../../lib/sageox/config.js'),
    import('../../lib/sageox/binding.js'),
    import('../../lib/skill-overrides/store.js'),
    import('../../lib/skill-overrides/resolve.js'),
    import('../../lib/skill-packs/sources.js'),
  ]);
  const uploads = await listSageoxUploads();
  if (options.project && !uploads.some(row => row.projectKey === options.project)) {
    console.error(chalk.red(`unknown project: ${options.project}`));
    return exitCli(1);
  }
  const selected = options.project ? uploads.filter(row => row.projectKey === options.project) : uploads;
  const registered = (await getPack('sageox')) !== null;
  const projects = await Promise.all(selected.map(async ({ projectKey, upload }) => {
    const pack = resolvePackToggle('sageox', await loadSkillOverrideLayers({ projectKey }));
    const link = await readSageoxLinkState(projectKey);
    return { project: projectKey, pack: pack.enabled ? 'on' : 'off', packSource: pack.source, upload, link };
  }));
  if (options.json) {
    console.log(JSON.stringify({ registered, projects }, null, 2));
    return;
  }
  if (!registered) console.log(chalk.yellow('The sageox pack is not registered. Add it with: pan skills pack add sageox'));
  const width = Math.max(7, ...projects.map(row => row.project.length));
  console.log(chalk.dim(`${'PROJECT'.padEnd(width)}  PACK  ${'SOURCE'.padEnd(7)}  ${'UPLOAD'.padEnd(8)}  LINK`));
  for (const row of projects) {
    console.log(`${row.project.padEnd(width)}  ${row.pack.padEnd(4)}  ${row.packSource.padEnd(7)}  ${(row.upload ? 'enabled' : 'disabled').padEnd(8)}  ${row.link}`);
  }
}

export async function skillsPackSageoxUploadCommand(state: string, options: SageoxUploadOptions): Promise<void> {
  if (state !== 'on' && state !== 'off') {
    console.error(chalk.red('state must be on or off'));
    return exitCli(1);
  }
  const { setSageoxUpload, SageoxConfigError } = await import('../../lib/sageox/config.js');
  let result;
  try {
    result = await setSageoxUpload(options.project, state === 'on');
  } catch (error) {
    if (error instanceof SageoxConfigError) {
      console.error(chalk.red(error.message));
      return exitCli(1);
    }
    throw error;
  }
  const value = state === 'on' ? 'enabled' : 'disabled';
  console.log(`sageox upload: ${value} for project ${options.project}${result.changed ? '' : ' (unchanged)'}`);
  if (state === 'on') {
    console.log('Redacted session transcripts and metadata from this project will be uploaded to the SageOx cloud ledger when the sageox pack is on.');
  }
}

/** Registers `pan skills` and its subcommands. */
export function registerSkillsCommands(program: Command): void {
  const skills = program.command('skills').description('List skills and set per-level on/off overrides');
  skills.command('list', { isDefault: true }).description('List skills with effective on/off state and its source')
    .option('--project <key>', 'Resolve for a project').option('--issue <id>', 'Resolve for an issue').option('--json', 'Output as JSON')
    .action(skillsListCommand);
  skills.command('set <args...>').description('Set a skill (<skill> <state>) or a pack (--pack <id> <state>) on, off, or inherit')
    .option('--project <key>', 'Project override').option('--issue <id>', 'Issue override')
    .option('--pack <id>', 'Set a whole skill pack instead of one skill')
    .option('--group <name>', 'Set every pack in a pack group (e.g. video)')
    .action(skillsSetCommand);
  const collect = (value: string, previous: string[]) => [...previous, value];
  skills.command('add <conversation>').description('Load skill packs or pack skills into a conversation (self = this one); Claude Code loads them in place')
    .option('--pack <id>', 'Pack to add (every non-opt-in skill)', collect, []).option('--skill <id>', 'pack/skill or skill to add', collect, [])
    .option('--off <id>', 'pack/skill or skill to turn off', collect, []).option('--restart', 'Restart the conversation when it cannot load them in place')
    .action(async (conversation: string, options: SkillsAddOptions) =>
      (await import('./skills-add.js')).skillsAddCommand(conversation, options));
  skills.command('packages').description('List the skills that come with a project\'s installed npm packages (loads nothing)')
    .option('--project <key>', 'Project to read (default: the current directory)').option('--issue <id>', "Read the issue's workspace")
    .option('--json', 'Output as JSON')
    .action(async (options: { project?: string; issue?: string; json?: boolean }) =>
      (await import('./skills-packages.js')).skillsPackagesCommand(options));
  skills.command('launch-settings', { hidden: true }).description('Resolve skill overrides for a managed launch (used by launchers)')
    .requiredOption('--harness <harness>', 'claude-code or codex').requiredOption('--cwd <dir>', 'Launch working directory')
    .option('--issue <id>', 'Issue id').option('--codex-home <dir>', 'CODEX_HOME to write (codex)')
    .option('--conversation <tmuxSession>', 'Conversation whose skill overrides apply (used by conversation launchers)')
    .option('--plugin-link <path>', 'Per-launch skill pack plugin link to point at the mount (claude-code)')
    .option('--launch-record <path>', 'Per-launch record of the skills this launch applied')
    .option('--role <role>', 'Pipeline role whose skill list and tracker servers apply (claude-code)')
    .action(skillsLaunchSettingsCommand);

  const pack = skills.command('pack').description('Register, update, and cache external skill packs pinned to a commit');
  pack.command('add [id] [url]')
    .description('Register a git skill pack at the commit a ref resolves to (enables nothing); known packs default the url and ref')
    .option('--group <name>', 'Add every pack of a pack group (e.g. video), each with its known url and ref')
    .option('--ref <ref>', 'Tag, branch or commit to pin (default: the known pack ref)')
    .option('--adapter <adapter>', 'plain, claude-plugin, deft-readonly, or gstack-runtime')
    .option('--browser', 'Also build the browser runtime (gstack; asks separately)')
    .option('--project <key>', 'Project whose npm packages are read (tanstack, npm:<name>)')
    .option('--issue <id>', "Read the npm packages in the issue's workspace")
    .option('--yes', 'Trust the resolved commit without asking').action(skillsPackAddCommand);
  pack.command('update <id>').description('Move a pack to the commit its ref (or --ref) now resolves to')
    .option('--ref <ref>', 'Switch to a different tag or branch').option('--yes', 'Trust the new commit without asking')
    .option('--project <key>', 'Project whose npm packages are read (npm package packs)')
    .option('--issue <id>', "Read the npm packages in the issue's workspace")
    .action(skillsPackUpdateCommand);
  pack.command('browser <id> [state]').description("Turn a runtime pack's browser runtime on or off (gstack)")
    .option('--yes', 'Trust without asking').action(skillsPackBrowserCommand);
  pack.command('key <id>').description("Save, replace or delete the API key a pack's server needs (hidden prompt)")
    .action(async (id: string) => (await import('./skills-pack-key.js')).skillsPackKeyCommand(id));
  pack.command('list [query]').description('List registered skill packs, or search all packs by name, maker, alias or skill')
    .option('--json', 'Output as JSON').option('--offline', 'Skip the update check (no network)')
    .action(skillsPackListCommand);
  pack.command('remove <id>').description('Unregister a pack, clear its global toggles, and delete its cache')
    .action(skillsPackRemoveCommand);
  pack.command('sync [id]').description('Re-fetch packs and extract their trusted commits (all packs when omitted)')
    .action(skillsPackSyncCommand);
  pack.command('gc').description('Remove unused skill pack mounts, dangling launch links, stale renders and orphaned pack state')
    .option('--max-age-days <n>', 'Keep unused mounts younger than this', '7').action(skillsPackGcCommand);

  const sageox = pack.command('sageox').description('SageOx pack state and per-project upload opt-in');
  sageox.command('status').description('Show, per project, the sageox pack state, the upload state and the link state')
    .option('--project <key>', 'Only this project').option('--json', 'Output as JSON')
    .action(skillsPackSageoxStatusCommand);
  sageox.command('upload <state>').description('Turn SageOx uploads on or off for a project (off by default)')
    .requiredOption('--project <key>', 'Project key').action(skillsPackSageoxUploadCommand);
  registerSkillsSageoxCommands(sageox);

  registerSkillsDeftCommands(skills);
}
