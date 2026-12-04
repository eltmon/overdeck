/**
 * PAN-5754 D-7: one forwarded `pan` verb. An isolated agent's CLI sends a verb that matches a row
 * to `POST /api/self/cli`; the dashboard runs it as a self job for the calling agent, with the
 * dashboard's rights, after checking the caller's role, its issue and every flag against the row.
 */
import type { AgentTokenRole } from '../../../../lib/mcp/agent-token.js';

/**
 * - `switch`: a bare flag;
 * - `value`: a flag with one value (`--flag value` or `--flag=value`);
 * - `values`: a variadic flag (`--on A B`), sent as one `--on=<v>` per value;
 * - `workspacePath`: a flag whose value the verb reads as a file; it must resolve inside the
 *   caller's workspace and outside the operator secret set.
 */
/** `sandboxedModel`: a model whose provider's default harness has an OS sandbox (`harnessIsSandboxed`). */
export type SelfCliFlagKind = 'switch' | 'value' | 'values' | 'workspacePath' | 'sandboxedModel';

export interface SelfCliVerb {
  /** The verb words, e.g. ['task', 'done']. */
  prefix: readonly string[];
  /** Token roles that may forward it. */
  roles: readonly AgentTokenRole[];
  /** Fixed positionals after the prefix (each an id or ref). */
  positionals: number;
  /** Extra ref positionals after the fixed ones (`task done <issue> <items...>`). */
  variadicRefs?: boolean;
  /** Trailing positionals after the fixed ones are joined into one text piece after `--`. */
  textTail?: boolean;
  /** Index of the positional that is the issue: it must equal the caller's issue. */
  issuePositional?: number;
  /** With the issue positional absent, the server appends the caller's issue (plan finalize). */
  defaultIssuePositional?: boolean;
  /** Positionals restricted to fixed values, by index (handoff: only `self`). */
  positionalValues?: Readonly<Record<number, readonly string[]>>;
  /** Index of a positional that must name a worker this caller spawned (its facts' parentId). */
  ownWorkerPositional?: number;
  /** Index of a positional that names a message target: it must pass `isolatedTargetAllowed`. */
  allowedTargetPositional?: number;
  /** Positionals the verb reads as paths, by index: checked like `workspacePath` flags. */
  pathPositionals?: readonly number[];
  /** Allowed long flags (no leading dashes). Anything else is refused. */
  flags: Readonly<Record<string, SelfCliFlagKind>>;
  /** Short flag aliases, e.g. { c: 'comment' }. */
  aliases?: Readonly<Record<string, string>>;
  /** A flag that names the issue: a supplied value must equal the caller's issue; the server injects `--<flag>=<caller issue>`. */
  issueFlag?: string;
  /** Flags the server always adds, with fixed values (`--<flag>=<value>`); the caller cannot set them. */
  injectFlags?: Readonly<Record<string, string>>;
  /** The body's `stdin` (at most 1 MiB) is written to the job; the server adds `--stdin`. */
  stdin?: boolean;
  /** Job timeout SELF_CLI_LONG_JOB_TIMEOUT_MS instead of 15 minutes. */
  longRunning?: boolean;
}

export const ALL_ISOLATED_ROLES: readonly AgentTokenRole[] = ['work', 'worker', 'plan', 'strike', 'sequencer', 'knowledge', 'review', 'test', 'ship'];
