/**
 * PAN-5754 WI-4: render an isolation policy as the Claude Code settings file an isolated
 * launch passes with `--settings`, and write it with the guard hook's policy file.
 *
 * Permission rules use the `//<abs>` form: a single leading `/` is relative to the
 * settings file and silently matches nothing (P17). Each path gets a bare rule (a file)
 * and a `/**` rule (a directory's contents), so the renderer never guesses which it is.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { isolationOwnerDir, type AgentIsolationOwnerKind } from './paths.js';
import { NO_OVERDECK_SETTINGS, type OverdeckClaudeSettings } from './overdeck-settings.js';
import { PROJECT_CONFIG_NAMES, serializePolicy, type IsolationPolicy } from './policy.js';

export const ISOLATION_GUARD_HOOK = 'agent-isolation-guard';
export const ISOLATION_POLICY_ENV = 'OVERDECK_ISOLATION_POLICY';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function permissionRules(tool: 'Read' | 'Edit', paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    const abs = `/${path.replace(/\/+$/, '')}`;
    return [`${tool}(${abs})`, `${tool}(${abs}/**)`];
  });
}

/**
 * PAN-6284: `Edit` rules for `.claude` and `.mcp.json` in every directory below every writable root.
 * They bind the file tools, for paths that do not exist yet too. The Linux sandbox ignores patterns,
 * so Bash is held by the literal paths in `denyWrite` instead.
 */
function projectConfigRules(roots: readonly string[]): string[] {
  return roots.flatMap((root) => permissionRules('Edit', PROJECT_CONFIG_NAMES.map((name) => join(root, '**', name))));
}

/** The characters of a name in `~/.claude/projects`; rules match without regard to case. */
const PROJECT_DIR_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz_.-';

/** `path` in a rule, where `*`, `?`, `[` and `]` would stand for something else than themselves. */
const literal = (path: string): string => path.replace(/[[\]*?\\]/g, '\\$&');

/** A gitignore class of every `PROJECT_DIR_CHARS` character not in `excluded` (`-` stays last, as a literal). */
function classWithout(excluded: ReadonlySet<string>): string {
  const ranges = ['0123456789', 'abcdefghijklmnopqrstuvwxyz'].flatMap((run) =>
    run.split('').map((char) => (excluded.has(char) ? ' ' : char)).join('').split(' ').filter(Boolean)
      .map((part) => (part.length > 2 ? `${part[0]}-${part.at(-1)}` : part)));
  return `[${ranges.join('')}${['_', '.', '-'].filter((char) => !excluded.has(char)).join('')}]`;
}

/**
 * PAN-7023: `Read` rules for everything in `root` except the directories `own`.
 *
 * Claude Code has no exception to a deny: an allow rule loses to it, a `!` rule does not work on an
 * absolute path, and neither `[!x]` nor `[^x]` negates (P42). Denying `root` itself would also stop
 * the agent from reading its own saved tool output. So the rules spell out the complement: for each
 * proper prefix of an own name, the names that end there and the names that go on with another
 * character. They hold for directories created later too, which a list of today's siblings would not.
 */
export function transcriptReadRules(root: string, own: readonly string[]): string[] {
  const names = [...new Set(own.map((dir) => basename(dir).toLowerCase()))];
  if (names.length === 0) return permissionRules('Read', [root]);
  const prefixes = new Set(names.flatMap((name) => Array.from({ length: name.length + 1 }, (_, end) => name.slice(0, end))));
  return [...prefixes].flatMap((prefix) => {
    const next = new Set(names.filter((name) => name.length > prefix.length && name.startsWith(prefix)).map((name) => name[prefix.length]!));
    return [
      `Read(/${literal(root)}/${literal(prefix)}${classWithout(next)}*)`,
      // `.` and `..` name no file. Claude Code resolves them, so a rule for `/home/op/.` would hide all of `/home/op` from Glob and Grep.
      ...(['', '.', '..', ...names].includes(prefix) ? [] : [`Read(/${literal(root)}/${literal(prefix)})`]),
    ];
  });
}

/** The characters of file names that `PROJECT_DIR_CHARS` leaves out, as ranges. `/` is in none, and the letters of ASCII are not here either. */
const OTHER_NAME_RANGES = [['\u0080', '\uffff'], [' ', '.'], [':', '@'], ['[', '`'], ['{', '~']] as const;

/** Every form of `chars` that matches the same without regard to case. */
function inAnyCase(chars: ReadonlySet<string>): Set<string> {
  const all = new Set(chars);
  const upper = new Set([...chars].filter((char) => char > '\u007f').map((char) => char.toUpperCase()));
  for (let code = 0x80; upper.size > 0 && code <= 0xffff; code++) {
    const char = String.fromCharCode(code);
    if (upper.has(char.toUpperCase())) all.add(char);
  }
  return all;
}

/**
 * A gitignore class of the `OTHER_NAME_RANGES` without `excluded`. The pattern language cannot name `*`, `?`, `]` and
 * `\` in a class, so they are only ever inside a range: one of them right beside an excluded character is left out.
 */
function otherClassWithout(excluded: ReadonlySet<string>): string {
  const skipped = inAnyCase(excluded);
  const isNameable = (code: number) => !'*?]\\'.includes(String.fromCharCode(code));
  let ranges = '';
  for (const [first, last] of OTHER_NAME_RANGES) {
    const [from, to] = [first.charCodeAt(0), last.charCodeAt(0)];
    const holes = [...skipped].map((char) => char.charCodeAt(0)).filter((code) => code >= from && code <= to).sort((a, b) => a - b);
    let start = from;
    for (const hole of [...holes, to + 1]) {
      let end = hole - 1;
      while (start <= end && !isNameable(start)) start++;
      while (start <= end && !isNameable(end)) end--;
      if (start <= end) ranges += start === end ? String.fromCharCode(start) : `${String.fromCharCode(start)}-${String.fromCharCode(end)}`;
      start = hole + 1;
    }
  }
  return `[${ranges}]`;
}

/**
 * PAN-8188: `Read` rules for everything outside `roots`: at each directory on the way to one, everything that is not
 * on the way. Like `transcriptReadRules`, they hold for files that are created later. The other characters have rules of
 * their own, so that a version of Claude Code that cannot read those still obeys the rest.
 */
export function readOnlyWithinRules(roots: readonly string[]): string[] {
  const ways = new Map<string, Set<string>>();
  for (const root of roots) {
    if (roots.some((other) => root.startsWith(`${other}/`))) continue;
    const parts = root.split('/').filter(Boolean);
    parts.forEach((name, depth) => {
      const parent = ['', ...parts.slice(0, depth)].join('/');
      ways.set(parent, (ways.get(parent) ?? new Set()).add(name.toLowerCase()));
    });
  }
  return [...ways].flatMap(([parent, found]) => {
    const names = [...found];
    const prefixes = new Set(names.flatMap((name) => Array.from({ length: name.length + 1 }, (_, end) => name.slice(0, end))));
    return [
      ...transcriptReadRules(parent, names.map((name) => `${parent}/${name}`)),
      ...[...prefixes].map((prefix) => {
        const next = new Set(names.filter((name) => name.length > prefix.length && name.startsWith(prefix)).map((name) => name[prefix.length]!));
        return `Read(/${literal(parent)}/${literal(prefix)}${otherClassWithout(next)}*)`;
      }),
    ];
  });
}

export function renderIsolationClaudeSettings(
  policy: IsolationPolicy,
  guardHookPath: string,
  policyFile: string,
  /** The Node that runs the guard; the agent must not be able to write it. */
  guardNode: string,
  /** What Overdeck itself keeps in project settings, which an isolated launch does not load. */
  overdeck: OverdeckClaudeSettings = NO_OVERDECK_SETTINGS,
): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowAllUnixSockets: policy.allowAllUnixSockets, allowedDomains: policy.allowedDomains },
      filesystem: {
        denyRead: policy.denyRead,
        allowRead: policy.allowRead,
        allowWrite: policy.allowWrite,
        denyWrite: policy.denyWrite,
      },
    },
    permissions: {
      deny: [
        ...policy.deniedTools,
        ...permissionRules('Read', policy.denyRead.filter((path) => path !== policy.claudeProjects.root)),
        ...transcriptReadRules(policy.claudeProjects.root, policy.claudeProjects.own),
        ...(policy.readOnlyWithin ? readOnlyWithinRules(policy.readOnlyWithin) : []),
        ...permissionRules('Edit', policy.denyWrite),
        ...projectConfigRules(policy.allowWrite),
        ...overdeck.deny,
      ],
    },
    hooks: {
      ...overdeck.hooks,
      PreToolUse: [
        ...(overdeck.hooks.PreToolUse ?? []),
        {
          matcher: 'Edit|Write|MultiEdit|NotebookEdit',
          // The guard fails closed (PAN-8130): only exit code 2 blocks an edit in every version of Claude
          // Code, and `onFailure` says the same since 2.1.295.
          hooks: [{
            type: 'command',
            command: `${ISOLATION_POLICY_ENV}=${shellQuote(policyFile)} ${shellQuote(guardNode)} ${shellQuote(guardHookPath)} || exit 2`,
            onFailure: 'block',
          }],
        },
      ],
    },
  };
}

/** `<home>/bin/agent-isolation-guard`, installed by `pan sync` from `sync-sources/hooks/`. */
export function isolationGuardHookPath(): string {
  return join(getOverdeckHome(), 'bin', ISOLATION_GUARD_HOOK);
}

/** Write `file` (0600) through a temp file and a rename. */
export async function writeAtomic(file: string, content: string): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/**
 * The `CLAUDE_ENV_FILE` script: Claude Code sources it before each Bash command, which runs in the
 * sandbox. Hooks and MCP servers, which run outside it, never see these variables (P29).
 */
export function renderBashEnvFile(vars: Record<string, string>, defaults: Record<string, string> = {}): string {
  return [
    ...Object.entries(vars).map(([key, value]) => `export ${key}=${shellQuote(value)}\n`),
    // As `pan` reads ~/.overdeck.env: a variable that is already set wins.
    ...Object.entries(defaults).map(([key, value]) => `[ -n "\${${key}+x}" ] || export ${key}=${shellQuote(value)}\n`),
    renderSandboxGitConfig(),
  ].join('');
}

/** Git config the agent's sandboxed git always runs with: rerere off, so it never writes rr-cache. */
export const SANDBOX_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [['rerere.enabled', 'false']];

/**
 * Sets `SANDBOX_GIT_CONFIG` in the `GIT_CONFIG_COUNT` entries already in the environment (Claude Code
 * sets its own there): an entry for the same key gets the value, otherwise one is appended, so
 * sourcing it twice changes nothing.
 */
function renderSandboxGitConfig(): string {
  return SANDBOX_GIT_CONFIG.map(([key, value]) => [
    '__od_n=${GIT_CONFIG_COUNT:-0}; __od_i=0; __od_has=',
    // An entry already naming the key is overridden in place, so the value always wins.
    'while [ "$__od_i" -lt "$__od_n" ]; do eval "__od_k=\\${GIT_CONFIG_KEY_$__od_i}"; if [ "$__od_k" = ' + shellQuote(key) + ' ]; then export "GIT_CONFIG_VALUE_$__od_i=' + value + '"; __od_has=1; fi; __od_i=$((__od_i + 1)); done',
    '[ -n "$__od_has" ] || export "GIT_CONFIG_KEY_$__od_n=' + key + '" "GIT_CONFIG_VALUE_$__od_n=' + value + '" "GIT_CONFIG_COUNT=$((__od_n + 1))"',
    'unset __od_n __od_i __od_has __od_k',
  ].join('\n')).join('\n') + '\n';
}

/**
 * Write `claude-settings.json`, `policy.json` and `bash-env.sh` (0600) under
 * `<home>/isolation/<kind>/<id>/` (0700). The directory is read-only to the sandbox.
 */
export async function writeIsolationFiles(
  owner: { kind: AgentIsolationOwnerKind; id: string },
  policy: IsolationPolicy,
  guardNode: string,
  bashEnv: Record<string, string> = {},
  overdeck: OverdeckClaudeSettings = NO_OVERDECK_SETTINGS,
  /** Set in sandboxed Bash only where the variable is not set already (`overdeckEnvSettings`). */
  bashEnvDefaults: Record<string, string> = {},
): Promise<{ settingsFile: string; policyFile: string; bashEnvFile: string }> {
  if (!owner.id || owner.id === '.' || owner.id === '..' || /[/\\\0]/.test(owner.id)) {
    throw new Error(`agent isolation: invalid owner id ${JSON.stringify(owner.id)}`);
  }
  const dir = isolationOwnerDir(owner.kind, owner.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const policyFile = join(dir, 'policy.json');
  const settingsFile = join(dir, 'claude-settings.json');
  await writeAtomic(policyFile, serializePolicy(policy));
  const settings = renderIsolationClaudeSettings(policy, isolationGuardHookPath(), policyFile, guardNode, overdeck);
  await writeAtomic(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  const bashEnvFile = join(dir, 'bash-env.sh');
  await writeAtomic(bashEnvFile, renderBashEnvFile(bashEnv, bashEnvDefaults));
  return { settingsFile, policyFile, bashEnvFile };
}
