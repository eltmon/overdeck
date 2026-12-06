/**
 * PAN-5567: the approval and sandbox settings an app-server thread opens with.
 *
 * `initCodexHome` writes `codex.permissionMode` (through `codexLaunchPermissions`) into the managed
 * `CODEX_HOME/config.toml`. Codex applies that file to a new thread, but `thread/resume` keeps the
 * settings stored with the thread, so a Settings change would never reach a resumed thread. The
 * app-server host therefore reads the three keys back and sends them explicitly on every
 * `thread/start`, `thread/resume` and `thread/fork`. `[sandbox_workspace_write]` (network access,
 * writable roots) is not sent: Codex reads it from `config.toml` whenever the sandbox is
 * `workspace-write`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from '@iarna/toml';

export interface CodexThreadPermissions {
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** `user` when `config.toml` names no reviewer: a resumed thread must drop an earlier `auto_review`. */
  approvalsReviewer: 'user' | 'auto_review';
}

const APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const REVIEWERS = new Set(['user', 'auto_review']);

/** The permission keys of `<codexHome>/config.toml`, or undefined when the file or either required key is missing or invalid. */
export function readCodexThreadPermissions(codexHome: string): CodexThreadPermissions | undefined {
  let config: Record<string, unknown>;
  try {
    config = parseToml(readFileSync(join(codexHome, 'config.toml'), 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const approvalPolicy = config.approval_policy;
  const sandbox = config.sandbox_mode;
  const reviewer = config.approvals_reviewer;
  if (typeof approvalPolicy !== 'string' || !APPROVAL_POLICIES.has(approvalPolicy)) return undefined;
  if (typeof sandbox !== 'string' || !SANDBOX_MODES.has(sandbox)) return undefined;
  return {
    approvalPolicy: approvalPolicy as CodexThreadPermissions['approvalPolicy'],
    sandbox: sandbox as CodexThreadPermissions['sandbox'],
    approvalsReviewer: typeof reviewer === 'string' && REVIEWERS.has(reviewer) ? reviewer as CodexThreadPermissions['approvalsReviewer'] : 'user',
  };
}
