/** PAN-8130: which agent a hook speaks for. There is no fallback name: an event without a sure sender is not sent (PAN-69). */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Identity {
  agentId: string | null;
  childSession: boolean;
}

const NOBODY: Identity = { agentId: null, childSession: false };

async function tmuxSessionName(env: NodeJS.ProcessEnv): Promise<string> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile('tmux', ['display-message', '-p', '#S'], { env, timeout: 2000, windowsHide: true }, (error, stdout) => {
      resolve(error ? '' : stdout.trim());
    });
  });
}

/** True when a process with this id lives and belongs to this user. Another user's process has only got the number of a dead one. */
export function processLives(pid: string): boolean {
  if (!/^[1-9]\d*$/.test(pid)) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * PAN-7478: a `claude` that an agent starts from its own shell inherits the agent's id, and its
 * hooks would report for the agent. Hooks of both see the same environment but for CLAUDE_PID, so
 * the first session of a launch leaves its launch and process id in agents/<id>/harness-owner, and
 * another process beside a living owner of that launch is a child. In doubt it is the agent's own
 * session: an agent must never lose its events.
 */
function isChildSession(env: NodeJS.ProcessEnv, dir: string): boolean {
  const claudePid = env.CLAUDE_PID ?? '';
  if (!/^\d+$/.test(claudePid)) return false;
  const launch = env.OVERDECK_LAUNCH_ID || '-';
  const path = join(dir, 'harness-owner');
  let owner = '';
  try {
    owner = readFileSync(path, 'utf8').split('\n', 1)[0] ?? '';
  } catch {
    // No owner yet.
  }
  const [, ownerLaunch, ownerPid = ''] = /^(\S*)\s*(.*)$/.exec(owner.trim()) ?? [];
  if (ownerLaunch === launch) {
    if (ownerPid === claudePid) return false;
    if (processLives(ownerPid)) return true;
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, `${launch} ${claudePid}\n`);
  } catch {
    // The next hook tries again.
  }
  return false;
}

export async function resolveIdentity(env: NodeJS.ProcessEnv, overdeckHome: string): Promise<Identity> {
  const name = env.OVERDECK_AGENT_ID || (env.TMUX ? await tmuxSessionName(env) : '');
  const agentId = name.replace(/[^A-Za-z0-9._-]/g, '');
  if (!agentId) return NOBODY;
  return isChildSession(env, join(overdeckHome, 'agents', agentId)) ? { agentId: null, childSession: true } : { agentId, childSession: false };
}
