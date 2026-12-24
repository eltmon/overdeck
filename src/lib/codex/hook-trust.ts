/**
 * PAN-6975: Codex hook trust in Overdeck-managed CODEX_HOMEs.
 *
 * Codex records hook trust in `config.toml` as one table per hook:
 *
 *   [hooks.state."/repo/.codex/hooks.json:post_tool_use:0:0"]
 *   enabled = true
 *   trusted_hash = "sha256:…"
 *
 * A hook runs only when its current hash equals `trusted_hash`; a hook whose
 * file changed shows as `modified`. Hooks run outside the sandbox, so Overdeck
 * never invents trust. It only carries entries the operator already made:
 *
 *  - `readCodexHookState` reads the entries of a config file (only a boolean
 *    `enabled` and a string `trusted_hash`, so nothing else is copied);
 *  - `codexHookStateToml` renders them for the per-agent config that
 *    `initCodexHome` rewrites on every launch and resume;
 *  - `writeCodexHookTrust` records a trust decision the operator made in the
 *    dashboard in the operator's own `~/.codex/config.toml`. It edits only the
 *    affected tables, so the rest of the file stays byte-for-byte the same.
 */
import { readFileSync } from 'node:fs';
import { readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parse as parseToml } from '@iarna/toml';

export interface CodexHookStateEntry {
  enabled?: boolean;
  trusted_hash?: string;
}

/** `[hooks.state]` entries by hook key (`<hooks.json path>:<event>:<group>:<handler>`). */
export type CodexHookState = Record<string, CodexHookStateEntry>;

export interface CodexHookTrust {
  key: string;
  hash: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hookStateOf(parsed: unknown): CodexHookState {
  const state = asRecord(asRecord(asRecord(parsed)['hooks'])['state']);
  const out: CodexHookState = {};
  for (const [key, raw] of Object.entries(state)) {
    const value = asRecord(raw);
    const entry: CodexHookStateEntry = {};
    if (typeof value['enabled'] === 'boolean') entry.enabled = value['enabled'];
    if (typeof value['trusted_hash'] === 'string') entry.trusted_hash = value['trusted_hash'];
    if (entry.enabled !== undefined || entry.trusted_hash !== undefined) out[key] = entry;
  }
  return out;
}

/** The hook trust entries in a Codex config file; `{}` when it is missing or does not parse. */
export function readCodexHookState(configPath: string): CodexHookState {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf-8');
  } catch {
    return {};
  }
  try {
    return hookStateOf(parseToml(text));
  } catch (error) {
    console.warn(`[codex] ignoring hook trust in ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

/**
 * The entries for a per-agent config: this home's own, with the operator's on
 * top. Most of a home's entries are copies inherited at an earlier launch, so
 * the operator's current entry wins for a hook both name: a hook the operator
 * re-trusts or disables after it changed reaches every conversation on its
 * next launch. A home keeps the entries the operator has none for, such as a
 * trust given in the native CLI for a hook the operator never trusted.
 */
export function mergeCodexHookState(agent: CodexHookState, operator: CodexHookState): CodexHookState {
  return { ...agent, ...operator };
}

/** TOML lines for the entries, sorted by key, each table preceded by a blank line. */
export function codexHookStateToml(state: CodexHookState): string[] {
  const lines: string[] = [];
  for (const key of Object.keys(state).sort()) {
    const entry = state[key]!;
    // JSON string syntax is a valid TOML basic string.
    lines.push('', `[hooks.state.${JSON.stringify(key)}]`);
    if (entry.enabled !== undefined) lines.push(`enabled = ${entry.enabled}`);
    if (entry.trusted_hash !== undefined) lines.push(`trusted_hash = ${JSON.stringify(entry.trusted_hash)}`);
  }
  return lines;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `[hooks.state."<key>"]` in basic- or literal-string form, with optional spaces and comment. */
function headerPattern(key: string): RegExp {
  const forms = [escapeRegExp(JSON.stringify(key))];
  if (!key.includes("'")) forms.push(escapeRegExp(`'${key}'`));
  return new RegExp(`^\\s*\\[\\s*hooks\\s*\\.\\s*state\\s*\\.\\s*(?:${forms.join('|')})\\s*\\]\\s*(?:#.*)?$`);
}

/** The config text with `trusted_hash` set for each hook; every other line is kept as it was. */
export function withCodexHookTrust(text: string, trust: readonly CodexHookTrust[]): string {
  const lines = text.split('\n');
  for (const { key, hash } of trust) {
    const hashLine = `trusted_hash = ${JSON.stringify(hash)}`;
    const pattern = headerPattern(key);
    const header = lines.findIndex(line => pattern.test(line));
    if (header < 0) {
      while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      if (lines.length > 0) lines.push('');
      lines.push(`[hooks.state.${JSON.stringify(key)}]`, hashLine, '');
      continue;
    }
    let end = header + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end += 1;
    const existing = lines.slice(header + 1, end).findIndex(line => /^\s*trusted_hash\s*=/.test(line));
    if (existing >= 0) lines[header + 1 + existing] = hashLine;
    else lines.splice(header + 1, 0, hashLine);
  }
  return lines.join('\n');
}

/**
 * Record the operator's trust decision in a Codex config file (normally
 * `~/.codex/config.toml`). Refuses a file that does not parse, and checks the
 * edited text parses to exactly the requested hashes before it replaces the
 * file, through a temporary file and a rename in the same directory. A
 * symlinked config is edited at its target.
 */
export async function writeCodexHookTrust(configPath: string, trust: readonly CodexHookTrust[]): Promise<void> {
  if (trust.length === 0) return;
  const target = await realpath(configPath).catch(() => configPath);
  let original = '';
  let mode = 0o600;
  try {
    original = await readFile(target, 'utf-8');
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    parseToml(original);
  } catch (error) {
    throw new Error(`${configPath} does not parse, so Overdeck left it unchanged: ${error instanceof Error ? error.message : String(error)}`);
  }
  const next = withCodexHookTrust(original, trust);
  const written = hookStateOf(parseToml(next));
  for (const { key, hash } of trust) {
    if (written[key]?.trusted_hash !== hash) {
      throw new Error(`could not record trust for ${key} in ${configPath}, so Overdeck left it unchanged`);
    }
  }
  const temp = join(dirname(target), `.${basename(target)}.overdeck-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temp, next, { mode });
  await rename(temp, target);
}
