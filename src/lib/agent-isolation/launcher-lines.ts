/**
 * PAN-5754 WI-6: the launcher-script lines an isolated launch adds. Kept out of
 * `launcher-generator.ts`, which is at its file-size cap.
 */
import { dirname, join } from 'node:path';

import { shellQuote } from '../shell-quote.js';
import { OVERDECK_AGENT_TOKEN_FILE, OVERDECK_ISOLATED } from './paths.js';
import { pathFilterLines } from './prerequisites.js';

/** What `prepareAgentIsolation` hands the launcher generator for one isolated launch. */
export interface LaunchIsolation {
  /** The Claude Code `--settings` file (claude-code launches only). */
  settingsFile?: string;
  /** PAN-8187: the only built-in tools the session gets; absent for all of them (claude-code launches only). */
  builtInTools?: string[];
  /** Overdeck's copy of the project's `CLAUDE.md` files, appended to the system prompt (claude-code launches only). */
  projectInstructionsFile?: string;
  /** PAN-8189: what the session of a managed bot is told, and where the launcher puts its system prompt. */
  managedBotContext?: { file: string; bundle: string };
  /** Exported before the harness starts. */
  env: Record<string, string>;
  /** Unset before the harness starts (a long-lived terminal server may carry a stale value). */
  unsetEnv: string[];
  /**
   * The real paths of the roots the agent can write (claude-code launches only). The launcher first
   * drops every PATH entry in or under one, and every empty or relative entry (`pathFilterLines`).
   */
  pathFilterRoots?: string[];
  /**
   * Directories put at the front of PATH, in this order: each holds only sandbox binaries the agent
   * cannot change, so no directory the agent can write shadows them (`prerequisites.ts`).
   */
  pathPrepend?: string[];
  /** Directories to create (0700) so a later server lands under its mask, or a deny can apply. */
  mkdirs: string[];
  /** Placeholder files to create when missing (never overwritten), so a write deny on them is enforced. */
  touchFiles?: Array<{ path: string; content: string }>;
  /** `<home>/isolation/roots/<agentId>.json`: the launcher records its pid and start time there (D-10). */
  rootFile: string;
}

/** True for the text of an isolated launch's launcher: `isolationLauncherLines` writes this export into every one. */
export function launcherIsIsolated(script: string): boolean {
  return script.split('\n').includes(`export ${OVERDECK_ISOLATED}=${shellQuote('1')}`);
}

/**
 * D-10: record this launcher's pid and kernel start time (field 22 of /proc/$$/stat, read after
 * the last `)` because the command name may hold spaces). `exec` keeps the pid, so the harness and
 * everything it starts descend from it. Skipped where there is no /proc (macOS).
 */
export function rootRegistrationLauncherLine(rootFile: string): string {
  const file = shellQuote(rootFile);
  return [
    `if [ -r /proc/$$/stat ]; then`,
    `PAN_ISO_STAT=$(cat /proc/$$/stat); PAN_ISO_STAT=\${PAN_ISO_STAT##*) };`,
    `PAN_ISO_START=$(printf '%s\\n' "$PAN_ISO_STAT" | awk '{print $20}');`,
    `mkdir -p -m 700 "$(dirname ${file})" && printf '{"pid":%s,"startTime":%s}\\n' "$$" "$PAN_ISO_START" > ${file}.tmp.$$ && mv -f ${file}.tmp.$$ ${file};`,
    `unset PAN_ISO_STAT PAN_ISO_START;`,
    `fi`,
  ].join(' ');
}

/**
 * Skill overrides (PAN-3942) pass their own `--settings` JSON in `$PAN_SKILL_SETTINGS`, and
 * Claude Code keeps one `--settings` value. So the launcher folds the skill JSON into a copy of
 * the isolation settings (arrays concatenated, objects merged, isolation scalars win) and clears
 * `$PAN_SKILL_SETTINGS`. Only the keys `pan skills launch-settings` emits are taken
 * (`skillOverrides`, `env`, `hooks`, `permissions.deny`, `deniedMcpServers`), so the skill JSON can
 * never widen the sandbox; a denied MCP server can only restrict it. A failed merge keeps the isolation file alone: the sandbox is never lost.
 */
const MERGE_SETTINGS_SCRIPT = 'const fs=require("fs");const [isoFile,skill,out]=process.argv.slice(1);'
  + 'const m=(a,b)=>{if(Array.isArray(a)&&Array.isArray(b))return [...new Set([...a,...b].map(x=>JSON.stringify(x)))].map(x=>JSON.parse(x));'
  + 'if(a&&b&&typeof a==="object"&&typeof b==="object"&&!Array.isArray(a)&&!Array.isArray(b)){const r={...a};for(const k of Object.keys(b))r[k]=k in a?m(a[k],b[k]):b[k];return r}return b===undefined?a:b};'
  + 'const raw=JSON.parse(skill),s={};for(const k of ["skillOverrides","env","hooks","deniedMcpServers"])if(raw[k]!==undefined)s[k]=raw[k];'
  + 'if(raw.permissions&&Array.isArray(raw.permissions.deny))s.permissions={deny:raw.permissions.deny};'
  + 'const merged=m(s,JSON.parse(fs.readFileSync(isoFile,"utf8")));'
  + 'const t=out+".tmp-"+process.pid;fs.writeFileSync(t,JSON.stringify(merged)+"\\n",{mode:384});fs.renameSync(t,out)';

function settingsMergeLines(settingsFile: string): string[] {
  const merged = join(dirname(settingsFile), 'claude-settings.merged.json');
  return [
    `PAN_ISO_SETTINGS=${shellQuote(settingsFile)}`,
    `if [ -n "\${PAN_SKILL_SETTINGS:-}" ]; then if node -e ${shellQuote(MERGE_SETTINGS_SCRIPT)} "$PAN_ISO_SETTINGS" "$PAN_SKILL_SETTINGS" ${shellQuote(merged)}; then PAN_ISO_SETTINGS=${shellQuote(merged)}; else echo "[launcher] WARNING: skill overrides not applied (isolation settings merge failed)" >&2; fi; PAN_SKILL_SETTINGS=''; fi`,
  ];
}

/** The PATH filter, which a launcher runs before any other command (empty when there is none). */
export function isolationPathFilterLines(isolation: LaunchIsolation | undefined): string[] {
  return isolation?.pathFilterRoots ? pathFilterLines(isolation.pathFilterRoots) : [];
}

/** The PATH filter, mkdir, export, PATH prepend, unset, settings-merge and root-registration lines, in that order. */
export function isolationLauncherLines(isolation: LaunchIsolation): string[] {
  const lines: string[] = [...isolationPathFilterLines(isolation)];
  if (isolation.mkdirs.length > 0) lines.push(`mkdir -p -m 700 ${isolation.mkdirs.map(shellQuote).join(' ')} 2>/dev/null || true`);
  // noclobber opens with O_EXCL: an existing file, or a symlink planted at the path, is left alone.
  for (const file of isolation.touchFiles ?? []) lines.push(`( set -C; printf '%s' ${shellQuote(file.content)} > ${shellQuote(file.path)} ) 2>/dev/null || true`);
  for (const [key, value] of Object.entries(isolation.env)) lines.push(`export ${key}=${shellQuote(value)}`);
  if (isolation.pathPrepend?.length) lines.push(`export PATH=${isolation.pathPrepend.map(shellQuote).join(':')}:"$PATH"`);
  if (isolation.unsetEnv.length > 0) lines.push(`unset ${isolation.unsetEnv.join(' ')}`);
  if (isolation.settingsFile) lines.push(...settingsMergeLines(isolation.settingsFile));
  lines.push(rootRegistrationLauncherLine(isolation.rootFile));
  return lines;
}

/**
 * ` --settings "$PAN_ISO_SETTINGS" --setting-sources user` for a claude-code command (the variable is
 * set by `isolationLauncherLines`), or `''`.
 *
 * PAN-6284: project settings, `.mcp.json`, skills and agents come from files the agent can commit, and
 * Claude Code runs their commands outside the Bash sandbox. So an isolated launch loads user settings
 * only, however a project file reached the directory. What Overdeck keeps in project settings is in
 * the `--settings` file (`overdeck-settings.ts`).
 *
 * PAN-8187: ` --tools=<names>` too when the launch names its built-in tools. Equals form, so that a prompt after
 * it is not read as one more tool.
 */
export function isolationSettingsArg(isolation: Pick<LaunchIsolation, 'settingsFile' | 'builtInTools'> | undefined): string {
  if (!isolation?.settingsFile) return '';
  const tools = isolation.builtInTools ? ` --tools=${shellQuote(isolation.builtInTools.join(','))}` : '';
  return ` --settings "$PAN_ISO_SETTINGS" --setting-sources user${tools}`;
}

/** D-15: the launcher's own post-exit `pan` calls keep the operator credential. */
export function launcherOwnPanPrefix(isolation: LaunchIsolation | undefined): string {
  return isolation ? `env -u ${OVERDECK_AGENT_TOKEN_FILE} ` : '';
}
