/**
 * Launcher bash for skill overrides (PAN-3942). A leaf module: the launcher
 * generator imports it, so it must not reach the override store (circular ESM
 * through settings-api). `./launch.ts` holds the resolution that the emitted
 * `pan skills launch-settings` step runs.
 *
 * Skill packs (PAN-4334): the same step points a per-launch plugin link at the
 * pack mount, and the Claude command passes it as `--plugin-dir` when it is a
 * directory. The link lives at `<OVERDECK_HOME>/launch/<launchKey>/skill-packs`.
 *
 * Deft (PAN-3943): the step writes a per-launch env file (Claude: `deft.env`
 * beside the plugin link; Codex: `$CODEX_HOME/overdeck-deft.env`). The
 * launcher reads it line by line and exports only three literal assignments;
 * the file is never sourced. The run-summary token (PAN-4820) is a literal
 * that the launcher maps to `<workingDir>/.overdeck/deft-run-summary.jsonl`,
 * quoted when the launcher is generated, so the file never carries a path.
 * The working dir is used rather than `$PWD` because the launcher reads the
 * file before it changes into the working dir.
 *
 * Skills you can load (PAN-6211): the step also writes the per-launch
 * available-skills file (Claude: `available-skills.md` beside the plugin link;
 * Codex: `$CODEX_HOME/overdeck-available-skills.md`).
 *
 * Launch record (PAN-6239): with `--launch-record`, the step writes
 * `<OVERDECK_HOME>/launch/<launchKey>/launched-skills.json` for both harnesses.
 * The launcher empties it first, so a failed step never leaves the last
 * launch's record (an empty file reads as "live state unknown").
 *
 * Pipeline roles (PAN-7457): a Claude launch of a pipeline role passes `--role`,
 * so the step adds that role's settings (`./role-launch.ts`), and starts Claude
 * with `--no-chrome`. Conversations, remote launches and Codex get neither.
 * A worker marked as a Chrome helper (PAN-7838) gets `CHROME_HELPER_ARGS` instead.
 */
import { dirname, join } from 'node:path';
import { CHROME_HELPER_ARGS, isChromeHelper } from '../agents/worker/chrome-marker.js';
import { getOverdeckHome } from '../paths.js';
import { shellQuote } from '../shell-quote.js';
import { ARG_REWRITING_VARIABLE } from '../windows/git-bash.js';
import { launchPipelineRole, type PipelineRole } from './role-profile.js';

const WARNING = `echo "[launcher] WARNING: skill overrides not applied" >&2`;

/** PAN-6239: the per-launch record file, in the launch dir. */
export const LAUNCH_RECORD_FILE = 'launched-skills.json';

/** PAN-6211: the per-launch "Skills you can load" file names. */
export const CLAUDE_AVAILABLE_SKILLS_FILE = 'available-skills.md';
export const CODEX_AVAILABLE_SKILLS_FILE = 'overdeck-available-skills.md';

/** Beside the plugin link: <OVERDECK_HOME>/launch/<key>/available-skills.md. */
export function claudeAvailableSkillsPath(pluginLink: string): string {
  return join(dirname(pluginLink), CLAUDE_AVAILABLE_SKILLS_FILE);
}

/** <CODEX_HOME>/overdeck-available-skills.md. */
export function codexAvailableSkillsPath(codexHome: string): string {
  return join(codexHome, CODEX_AVAILABLE_SKILLS_FILE);
}

/**
 * Bash that exports the allowlisted Deft env lines from `file` (already
 * shell-quoted). `workingDir` is the launch's working dir, unquoted.
 */
export function deftEnvReadLine(file: string, workingDir: string): string {
  const runSummary = shellQuote(join(workingDir, '.overdeck', 'deft-run-summary.jsonl'));
  return `if [ -f ${file} ]; then while IFS= read -r PAN_DEFT_LINE; do case "$PAN_DEFT_LINE" in DEFT_DIRECTIVE_DISABLE=1) export DEFT_DIRECTIVE_DISABLE=1 ;; DEFT_ORCHESTRATOR=overdeck) export DEFT_ORCHESTRATOR=overdeck ;; DEFT_RUN_SUMMARY_PATH=overdeck) export DEFT_RUN_SUMMARY_PATH=${runSummary} ;; esac; done < ${file}; fi`;
}

/** Bash for the launcher step that resolves overrides before the harness starts. */
export function launcherSkillOverrideLines(opts: {
  harness: 'claude-code' | 'codex';
  workingDir: string;
  issueId?: string;
  pluginLink?: string;
  /** PAN-4486: conversation tmux session whose row skill map applies. */
  conversation?: string;
  /** PAN-6239: the per-launch record file the step writes. */
  launchRecord?: string;
  /** PAN-7457: the pipeline role whose settings the step adds (claude-code). */
  role?: PipelineRole;
  platform?: NodeJS.Platform;
}): string[] {
  const args = [`--harness ${opts.harness}`, `--cwd ${shellQuote(opts.workingDir)}`];
  if (opts.issueId) args.push(`--issue ${shellQuote(opts.issueId)}`);
  if (opts.conversation) args.push(`--conversation ${shellQuote(opts.conversation)}`);
  if (opts.role) args.push(`--role ${opts.role}`);
  const link = opts.harness === 'claude-code' && opts.pluginLink ? shellQuote(opts.pluginLink) : undefined;
  if (link) args.push(`--plugin-link ${link}`);
  const record = opts.launchRecord ? shellQuote(opts.launchRecord) : undefined;
  if (record) args.push(`--launch-record ${record}`);
  const command = `pan skills launch-settings ${args.join(' ')}`;
  // PAN-6239: empty the record first, so a failed step never leaves the last launch's record.
  const resetRecord =
    record && opts.launchRecord
      ? [`{ mkdir -p ${shellQuote(dirname(opts.launchRecord))} && : > ${record}; } 2>/dev/null || true`]
      : [];
  if (opts.harness === 'claude-code') {
    // A zero exit with stray stdout (an update notice, a banner) must not reach
    // `claude --settings`: keep only empty output or one JSON object.
    // PAN-8132: on Windows the harness line switches the argument rewriting of Git Bash off, so the
    // settings are never empty there: they switch it on again for the agent's own Bash.
    const windows = (opts.platform ?? process.platform) === 'win32';
    const fallback = windows ? shellQuote(JSON.stringify({ env: { [ARG_REWRITING_VARIABLE]: '' } })) : `''`;
    const accepted = windows ? `'{'*'}'` : `''|'{'*'}'`;
    const lines = [
      `if ! PAN_SKILL_SETTINGS="$(${command})"; then ${WARNING}; PAN_SKILL_SETTINGS=${fallback}; fi`,
      `case "$PAN_SKILL_SETTINGS" in ${accepted}) ;; *) ${WARNING}; PAN_SKILL_SETTINGS=${fallback} ;; esac`,
    ];
    if (link && opts.pluginLink) {
      // PAN-6211 FR-11: empty the available-skills file first, so a failed step never re-injects the last launch's block.
      const available = shellQuote(claudeAvailableSkillsPath(opts.pluginLink));
      lines.unshift(`{ mkdir -p ${shellQuote(dirname(opts.pluginLink))} && : > ${available}; } 2>/dev/null || true`);
      lines.push(`if [ -d ${link} ]; then PAN_SKILL_PLUGIN_DIR=${link}; else PAN_SKILL_PLUGIN_DIR=''; fi`);
      lines.push(deftEnvReadLine(shellQuote(join(dirname(opts.pluginLink), 'deft.env')), opts.workingDir));
    }
    return [...resetRecord, ...lines];
  }
  return [
    ...resetRecord,
    // PAN-6211 FR-11: empty the available-skills file first, so a failed step never re-injects the last launch's block.
    `{ : > "$CODEX_HOME/${CODEX_AVAILABLE_SKILLS_FILE}"; } 2>/dev/null || true`,
    `${command} --codex-home "$CODEX_HOME" || ${WARNING}`,
    deftEnvReadLine('"$CODEX_HOME/overdeck-deft.env"', opts.workingDir),
  ];
}

/** The Claude command suffix that passes the resolved settings, when the step was emitted. */
export function claudeSkillSettingsArg(emitted: boolean): string {
  return emitted ? ' ${PAN_SKILL_SETTINGS:+--settings "$PAN_SKILL_SETTINGS"}' : '';
}

/** The Claude command suffix that passes the skill pack plugin dir, when the link step was emitted. */
export function claudeSkillPluginDirArg(emitted: boolean): string {
  return emitted ? ' ${PAN_SKILL_PLUGIN_DIR:+--plugin-dir "$PAN_SKILL_PLUGIN_DIR"}' : '';
}

/** The LauncherConfig fields that decide whether and how a launch applies skill overrides. */
export interface SkillOverrideLaunchConfig {
  harness?: string;
  role?: string;
  spawnMode?: string;
  workingDir: string;
  codexHome?: string;
  managedStateKey?: string;
  sessionId?: string;
  overdeckEnv?: { issueId?: string; agentId?: string };
}

const LAUNCH_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * The per-launch directory `<OVERDECK_HOME>/launch/<key>`, or undefined when the key
 * is empty, `.`/`..`, or holds anything outside `[A-Za-z0-9._-]` (PAN-6239).
 */
export function launchDirFor(key: string | undefined): string | undefined {
  if (!key || !LAUNCH_KEY_PATTERN.test(key) || key === '.' || key === '..') return undefined;
  return join(getOverdeckHome(), 'launch', key);
}

/**
 * PD-2: the per-launch plugin link, keyed like the launcher's managed state
 * (`managedStateKey ?? agentId ?? sessionId`). No usable key ⇒ no link, so
 * the launch runs without packs.
 */
export function skillPackLinkPath(config: SkillOverrideLaunchConfig): string | undefined {
  const dir = launchDirFor(launchKeyOf(config));
  return dir ? join(dir, 'skill-packs') : undefined;
}

/** The launch key: `managedStateKey ?? agentId ?? sessionId`. */
function launchKeyOf(config: SkillOverrideLaunchConfig): string | undefined {
  return config.managedStateKey ?? config.overdeckEnv?.agentId ?? config.sessionId;
}

/** PAN-6239: the launch record path for a launch config, or undefined without a usable launch key. */
function launchRecordFor(config: SkillOverrideLaunchConfig): string | undefined {
  const dir = launchDirFor(launchKeyOf(config));
  return dir ? join(dir, LAUNCH_RECORD_FILE) : undefined;
}

/** A conversation launch keys its managed state by tmux session, which the step uses to reread the row. */
function conversationKey(config: SkillOverrideLaunchConfig): string | undefined {
  return config.spawnMode === 'conversation' ? config.managedStateKey : undefined;
}

/** Local launches of the harness apply overrides; remote (Fly) launches do not. */
function appliesTo(config: SkillOverrideLaunchConfig, harness: 'claude-code' | 'codex'): boolean {
  return config.spawnMode !== 'remote' && (config.harness ?? 'claude-code') === harness;
}

/**
 * Claude Code: the resolve step, and a base command that passes the resolved
 * settings. Both Claude command shapes start from `baseCommand`.
 */
export function claudeSkillOverrideLaunch<T extends SkillOverrideLaunchConfig & { baseCommand?: string }>(
  config: T,
): { config: T; lines: string[] } {
  if (!appliesTo(config, 'claude-code')) return { config, lines: [] };
  const link = skillPackLinkPath(config);
  const role = launchPipelineRole(config);
  // PAN-7457: Claude in Chrome drives the user's own browser; of the pipeline roles, only a Chrome helper uses it.
  const chrome = isChromeHelper(config.overdeckEnv?.agentId ?? config.managedStateKey) ? CHROME_HELPER_ARGS : '--no-chrome';
  const suffix = (role ? ` ${chrome}` : '') + claudeSkillSettingsArg(true) + claudeSkillPluginDirArg(link !== undefined);
  return {
    config: config.baseCommand ? { ...config, baseCommand: config.baseCommand + suffix } : config,
    lines: launcherSkillOverrideLines({
      harness: 'claude-code',
      workingDir: config.workingDir,
      issueId: config.overdeckEnv?.issueId,
      pluginLink: link,
      conversation: conversationKey(config),
      launchRecord: launchRecordFor(config),
      role,
    }),
  };
}

/**
 * PAN-6211 FR-12: the Claude launch's available-skills file, or undefined when the launch runs no
 * pack step (another harness, a remote launch, or no launch key).
 */
export function claudeAvailableSkillsFileFor(config: SkillOverrideLaunchConfig): string | undefined {
  if (!appliesTo(config, 'claude-code')) return undefined;
  const link = skillPackLinkPath(config);
  return link ? claudeAvailableSkillsPath(link) : undefined;
}

/**
 * PAN-6211 FR-13: the Codex launch's available-skills file, or undefined when the launch runs no
 * pack step (another harness, a remote launch, or no CODEX_HOME).
 */
export function codexAvailableSkillsFileFor(config: SkillOverrideLaunchConfig): string | undefined {
  return appliesTo(config, 'codex') && config.codexHome ? codexAvailableSkillsPath(config.codexHome) : undefined;
}

/** Codex: the step that writes the per-agent config block; it needs CODEX_HOME exported first. */
export function codexSkillOverrideLines(config: SkillOverrideLaunchConfig): string[] {
  if (!appliesTo(config, 'codex') || !config.codexHome) return [];
  return launcherSkillOverrideLines({
    harness: 'codex',
    workingDir: config.workingDir,
    issueId: config.overdeckEnv?.issueId,
    conversation: conversationKey(config),
    launchRecord: launchRecordFor(config),
  });
}
