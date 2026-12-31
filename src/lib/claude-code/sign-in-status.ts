/**
 * What `claude auth status` says for a session in a folder (PAN-8132 D-7).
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
import { claudeProgramEnv } from '../windows/git-bash.js';
import { claudeTrustTargets } from '../workspace-manager/worktree-ops.js';

const STATUS_TIMEOUT_MS = 10_000;
/** A waiting conversation asks every few seconds, and each answer costs a process. */
const SHARED_FOR_MS = 15_000;
const SIGN_IN_VARIABLE = /^(ANTHROPIC|CLAUDE_CODE)_/;

export interface SessionFolder {
  cwd: string;
  issueId?: string;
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

async function askClaude(program: string, folder: SessionFolder): Promise<string> {
  const env = { ...process.env, ...await projectLaunchEnv(folder), ...await projectSettingsEnv(folder.cwd), ...await claudeProgramEnv() };
  return new Promise((resolve, reject) => {
    execFile(program, ['auth', 'status'], { cwd: folder.cwd, env, timeout: STATUS_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      // It ends with 1 when nobody is signed in and prints its answer all the same.
      if (error && (error.killed || !stdout)) reject(error);
      else resolve(stdout);
    });
  });
}

const answers = new Map<string, { until: number; answer: Promise<string> }>();

/** What the command prints. Conversations in one folder share an answer. Rejects when it does not end in time. */
export function readClaudeStatus(program: string, folder: SessionFolder): Promise<string> {
  const now = Date.now();
  for (const [key, { until }] of answers) if (until <= now) answers.delete(key);
  const key = JSON.stringify([program, folder.cwd, folder.issueId]);
  const known = answers.get(key);
  if (known) return known.answer;
  const answer = askClaude(program, folder);
  answers.set(key, { until: now + SHARED_FOR_MS, answer });
  return answer;
}
