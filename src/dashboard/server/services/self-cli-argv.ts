/**
 * PAN-5754 D-7: validate a forwarded argv against its verb row and rebuild it from typed pieces.
 *
 * A self job runs outside the agent's sandbox with the dashboard's rights, so this is the boundary:
 * only the row's flags pass (anything else is 400 `disallowed-flag`); the issue positional and the
 * issue flag must equal the caller's issue (400 `issue-mismatch`); a flag or positional the verb
 * reads as a path must resolve inside the caller's workspace and outside the operator secret set
 * (400 `path-outside-workspace`), and is passed on as that resolved path. The argv is rebuilt only
 * through `buildArgvFromPieces`, so caller text never lands before the prefix or as a flag.
 */
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { OVERDECK_HOME_SECRET_ENTRIES, OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT } from '../../../lib/agent-isolation/policy.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { defaultHarnessForModel, harnessIsSandboxed, isolatedTargetFor, type IsolatedCaller } from '../isolated-agent-fence.js';
import type { SelfCaller } from '../self-caller.js';
import { buildArgvFromPieces, SelfJobArgError, type SelfJobArg } from './self-job-argv.js';
import type { SelfCliVerb } from './self-cli-verbs/index.js';

export class SelfCliError extends Error {
  constructor(readonly status: 400 | 403, readonly code: string, message: string) {
    super(message);
  }
}

export interface SelfCliArgvDeps {
  realpath?: (path: string) => Promise<string>;
  overdeckHome?: string;
  /** The agent or conversation that spawned a worker, or null. */
  workerParentOf?: (workerId: string) => Promise<string | null>;
  /** True when a model launches on a harness with an OS sandbox (`sandboxedModel` flags). */
  modelSandboxed?: (model: string) => boolean;
  /** The isolated-agent fence's target rule (`isolatedTargetFor`): the canonical id, or null. */
  resolveTarget?: (caller: IsolatedCaller, target: string) => string | null;
}

async function defaultWorkerParentOf(workerId: string): Promise<string | null> {
  const { readWorkerFacts } = await import('../../../lib/agents/worker/facts.js');
  return (await readWorkerFacts(workerId).catch(() => null))?.parentId ?? null;
}

const bad = (code: string, message: string) => new SelfCliError(400, code, message);

function under(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * The real path of `path`; for a path the verb will create (a reviewer's output), the real path of
 * its deepest existing ancestor with the missing remainder appended.
 */
async function realExisting(path: string, real: (path: string) => Promise<string>): Promise<string> {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(await real(current), ...missing);
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** The resolved real path of `value`, if it lies in the caller's workspace and outside the secret set. */
async function workspacePath(value: string, caller: SelfCaller, deps: SelfCliArgvDeps): Promise<string> {
  const real = deps.realpath ?? ((path: string) => realpath(path));
  const expanded = value === '~' ? homedir() : value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  const absolute = resolve(caller.cwd, expanded);
  let resolved: string;
  let workspace: string;
  try {
    workspace = await real(caller.cwd);
    resolved = await realExisting(absolute, real);
  } catch {
    throw bad('path-outside-workspace', `${value} does not resolve to a path in your workspace`);
  }
  const home = deps.overdeckHome ?? getOverdeckHome();
  const secret = [...OVERDECK_HOME_SECRET_ENTRIES, ...OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT].some((entry) => under(resolved, join(home, entry)));
  if (!under(resolved, workspace) || secret) throw bad('path-outside-workspace', `${value} is outside your workspace`);
  return resolved;
}

function sameIssue(value: string, caller: SelfCaller): boolean {
  return caller.issueId !== null && value.toLowerCase() === caller.issueId.toLowerCase();
}

/** The argv a self job runs for `argv`, which `row` matched. Throws SelfCliError. */
export async function buildSelfCliArgv(row: SelfCliVerb, argv: readonly string[], caller: SelfCaller, deps: SelfCliArgvDeps = {}): Promise<string[]> {
  const tokens = argv.slice(row.prefix.length);
  const positionals: string[] = [];
  const flagPieces: SelfJobArg[] = [];
  let afterDashDash = false;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (afterDashDash || token === '-' || !token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDashDash = true;
      continue;
    }
    let name: string;
    let inline: string | undefined;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      name = eq < 0 ? token.slice(2) : token.slice(2, eq);
      inline = eq < 0 ? undefined : token.slice(eq + 1);
    } else {
      const alias = row.aliases?.[token.slice(1)];
      if (alias === undefined) throw bad('disallowed-flag', `${token} is not allowed for a forwarded pan ${row.prefix.join(' ')}`);
      name = alias;
    }
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const next = tokens[index + 1];
      if (next === undefined) throw bad('missing-value', `--${name} needs a value`);
      index += 1;
      return next;
    };

    if (row.issueFlag === name) {
      const value = takeValue();
      if (!sameIssue(value, caller)) throw bad('issue-mismatch', `--${name} must be your own issue`);
      continue;
    }
    const kind = row.flags[name];
    if (kind === undefined) throw bad('disallowed-flag', `--${name} is not allowed for a forwarded pan ${row.prefix.join(' ')}`);
    if (kind === 'switch') {
      if (inline !== undefined) throw bad('disallowed-flag', `--${name} takes no value`);
      flagPieces.push({ switch: name });
    } else if (kind === 'values') {
      const values = inline !== undefined ? [inline] : [];
      while (inline === undefined && tokens[index + 1] !== undefined && !tokens[index + 1]!.startsWith('-')) values.push(tokens[++index]!);
      if (values.length === 0) throw bad('missing-value', `--${name} needs a value`);
      for (const value of values) flagPieces.push({ flag: name, value });
    } else {
      const value = takeValue();
      if (kind === 'sandboxedModel' && !(deps.modelSandboxed ?? ((model: string) => harnessIsSandboxed(defaultHarnessForModel(model))))(value)) {
        throw bad('disallowed-argument', `--${name} ${value} would start a harness without an OS sandbox`);
      }
      flagPieces.push({ flag: name, value: kind === 'workspacePath' ? await workspacePath(value, caller, deps) : value });
    }
  }

  const fixed = positionals.slice(0, row.positionals);
  const extra = positionals.slice(row.positionals);
  if (extra.length > 0 && !row.variadicRefs && !row.textTail) throw bad('too-many-arguments', `too many arguments for pan ${row.prefix.join(' ')}`);
  if (row.issuePositional !== undefined) {
    const issue = fixed[row.issuePositional];
    if (issue === undefined) {
      if (row.defaultIssuePositional && caller.issueId !== null && fixed.length === row.issuePositional) fixed.push(caller.issueId);
    } else if (!sameIssue(issue, caller)) {
      throw bad('issue-mismatch', `${issue} is not your issue`);
    }
  }
  for (const [index, allowed] of Object.entries(row.positionalValues ?? {})) {
    const value = fixed[Number(index)];
    if (value !== undefined && !allowed.includes(value)) throw bad('disallowed-argument', `${value} is not allowed here (only ${allowed.join(', ')})`);
  }
  if (row.ownWorkerPositional !== undefined && fixed[row.ownWorkerPositional] !== undefined) {
    const parent = await (deps.workerParentOf ?? defaultWorkerParentOf)(fixed[row.ownWorkerPositional]!);
    const self = [caller.agentId, caller.tmuxSession].filter((id): id is string => id !== null);
    if (parent === null || !self.includes(parent)) throw new SelfCliError(403, 'not-own-worker', `${fixed[row.ownWorkerPositional]} is not a worker you started`);
  }
  if (row.allowedTargetPositional !== undefined) {
    const target = fixed[row.allowedTargetPositional];
    const resolve = deps.resolveTarget ?? ((self: IsolatedCaller, name: string) => isolatedTargetFor(self, name));
    if (target !== undefined) {
      const canonical = resolve({ agentId: caller.agentId, agentKind: caller.agentKind }, target);
      if (canonical === null) {
        throw new SelfCliError(403, 'target-not-allowed', `${target} is not a target you may message: only your own issue's agents, your parent and the agents you started. Use pan ask, or comment on the issue.`);
      }
      fixed[row.allowedTargetPositional] = canonical;
    }
  }
  for (const index of row.pathPositionals ?? []) {
    if (fixed[index] !== undefined) fixed[index] = await workspacePath(fixed[index]!, caller, deps);
  }

  // A resolved path is absolute, which a ref may not be (H-6), so a path positional (always the
  // last one) goes after `--`, where pan reads it as a positional and never as a flag.
  const pathIndexes = new Set(row.pathPositionals ?? []);
  if ([...pathIndexes].some((index) => index !== row.positionals - 1) || (pathIndexes.size > 0 && (row.textTail || row.variadicRefs))) {
    throw bad('bad-verb-row', `pan ${row.prefix.join(' ')}: a path positional must be the last one`);
  }
  const refs = fixed.filter((_, index) => !pathIndexes.has(index));
  const pathTail = fixed.filter((_, index) => pathIndexes.has(index));
  const pieces: SelfJobArg[] = [...refs.map((ref) => ({ ref })), ...(row.variadicRefs ? extra.map((ref) => ({ ref })) : []), ...flagPieces];
  if (row.issueFlag) {
    if (caller.issueId === null) throw bad('issue-mismatch', `--${row.issueFlag} needs an issue, and your token has none`);
    pieces.push({ flag: row.issueFlag, value: caller.issueId });
  }
  for (const [flag, value] of Object.entries(row.injectFlags ?? {})) pieces.push({ flag, value });
  if (row.stdin) pieces.push({ switch: 'stdin' });
  if (row.textTail && extra.length > 0) pieces.push({ rest: [extra.join(' ')] });
  else if (pathTail.length > 0) pieces.push({ rest: pathTail });
  try {
    return buildArgvFromPieces(row.prefix, pieces);
  } catch (error) {
    if (error instanceof SelfJobArgError) throw bad(error.code, error.message);
    throw error;
  }
}
