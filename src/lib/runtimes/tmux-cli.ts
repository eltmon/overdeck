import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureOverdeckTmuxServerAsync, getManagedTmuxSocketName } from '../tmux.js';
import { buildPaneServerEnv, redactEnvValues } from '../child-env.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// PAN-3673: never hardcode the shared socket — a non-default OVERDECK_HOME stack
// owns a derived socket, and these commands must target this process's socket.
function tmuxSocketArgs(): string {
  return `-L ${shellQuote(getManagedTmuxSocketName())}`;
}

export async function tmuxSessionExists(agentId: string): Promise<boolean> {
  try {
    await execAsync(`tmux ${tmuxSocketArgs()} has-session -t ${shellQuote(agentId)} 2>/dev/null`);
    return true;
  } catch {
    return false;
  }
}

export async function tmuxKillSession(agentId: string): Promise<void> {
  await execAsync(`tmux ${tmuxSocketArgs()} kill-session -t ${shellQuote(agentId)} 2>/dev/null || true`);
}

/**
 * PAN-5720: the env (provider keys among it) goes to tmux as `-e KEY=VALUE` argv, never into a
 * shell string, the managed server is started first (PAN-5743), and a failure reports tmux's own error with every env value redacted, because
 * Node's exec error message repeats the whole command line.
 */
export async function tmuxCreateSession(agentId: string, workspace: string, command: string, env: Record<string, string> = {}): Promise<void> {
  const args = ['-L', getManagedTmuxSocketName(), 'new-session', '-d', '-s', agentId, '-c', workspace];
  for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`);
  args.push(`bash -lc ${shellQuote(command)}`);
  // PAN-5743 (PAN-1798): the managed server must already live in its own unit, so this
  // session never founds it and the server never inherits this spawn's environment.
  await ensureOverdeckTmuxServerAsync(buildPaneServerEnv());
  try {
    await execFileAsync('tmux', args);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
    throw new Error(`tmux new-session failed for ${agentId}: ${redactEnvValues(stderr || 'no output', Object.values(env))}`);
  }
}
