/**
 * What `claude auth status` says for a session in a folder (PAN-8132).
 *
 * A project can sign Claude Code in: with Bedrock, a gateway token or a key in its Claude settings, or with its
 * `secrets_file`. So the command runs in that folder with the environment of a launch. It reads Bedrock and
 * `apiKeyHelper` from the settings of the folder itself, but not a token in their `env`, which a session does use.
 * Its sign-in variables are therefore passed along, and only those: a repository sets no other variable of a
 * process that the dashboard starts.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { projectLaunchEnv } from '../projects/launch-env.js';
import { isSignInHiddenFromTrial } from '../trial/shared-things.js';
import { claudeProgramEnv } from '../windows/git-bash.js';
import { claudeTrustTargets } from '../workspace-manager/worktree-ops.js';

const STATUS_TIMEOUT_MS = 5_000;
const SIGN_IN_VARIABLE = /^(ANTHROPIC|CLAUDE_CODE)_/;

export interface SessionFolder {
  cwd: string;
  issueId?: string | null;
}

async function settingsEnv(path: string): Promise<Record<string, string>> {
  try {
    const { env } = JSON.parse(await readFile(path, 'utf8')) as { env?: Record<string, unknown> };
    return Object.fromEntries(Object.entries(env ?? {}).filter((entry): entry is [string, string] => SIGN_IN_VARIABLE.test(entry[0]) && typeof entry[1] === 'string'));
  } catch {
    return {}; // No such file, or none that Claude Code can read either.
  }
}

/** A session also reads the local settings of the main checkout around its folder; the folder's own ones win. */
async function projectSettingsEnv(cwd: string): Promise<Record<string, string>> {
  const around = (await claudeTrustTargets(cwd)).filter((dir) => dir !== cwd).map((dir) => join(dir, '.claude', 'settings.local.json'));
  const files = [...around, join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
  return Object.assign({}, ...await Promise.all(files.map(settingsEnv))) as Record<string, string>;
}

/** The `loggedIn` of a complete JSON answer. Null: the answer does not say. */
export function isClaudeSignedIn(stdout: string): boolean | null {
  try {
    const loggedIn = (JSON.parse(stdout) as { loggedIn?: unknown } | null)?.loggedIn;
    return typeof loggedIn === 'boolean' ? loggedIn : null;
  } catch {
    return null;
  }
}

/** What the command prints; `base` is the environment for the model. Rejects when it does not end in time. */
export async function readClaudeStatus(program: string, { cwd, issueId }: SessionFolder, base: NodeJS.ProcessEnv = process.env): Promise<string> {
  // The program would answer for the keychain of the person, which a trial does not use (PAN-8467).
  if (isSignInHiddenFromTrial('claude')) return JSON.stringify({ loggedIn: false });
  const env = { ...base, ...await projectLaunchEnv({ cwd, issueId: issueId ?? undefined }), ...await projectSettingsEnv(cwd), ...await claudeProgramEnv() };
  return new Promise((resolve, reject) => {
    execFile(program, ['auth', 'status'], { cwd, env, timeout: STATUS_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      // It ends with 1 when nobody is signed in and prints its answer all the same.
      if (error && (error.killed || !stdout)) reject(error);
      else resolve(stdout);
    });
  });
}
