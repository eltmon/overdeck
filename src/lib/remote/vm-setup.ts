/**
 * Remote VM setup shared by every remote provider (PAN-5838 D-11).
 *
 * Credential sync and Claude Code configuration for a fresh remote VM, written
 * over a `run(command)` callback so a Fly Machine (SSH through flyctl) and a
 * Sprite (WebSocket exec) pre-answer the same Claude Code startup dialogs from
 * one place. Secret values travel base64-encoded inside the command, never as
 * a separate argument, and are never logged.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { getIsolatedPlaywrightMcpConfig } from '../claude-mcp.js';
import { BYPASS_PERMISSION_MODE, buildClaudeUserSettings } from '../claude-permissions.js';
import { listOwnerships } from '../fleet/owner-assign.js';
import { vendorLabel } from '../fleet/owner-vendors.js';
import { runGh } from '../github-quota/run-gh.js';
import type { ExecResult } from './interface.js';

const execAsync = promisify(exec);

/** Runs one shell command on the remote VM. */
export type VmRun = (command: string) => Promise<ExecResult>;

/**
 * Sync Claude Code credentials to the remote VM.
 * Linux stores them at ~/.claude/.credentials.json; macOS in the Keychain.
 */
export async function syncClaudeCredentials(run: VmRun): Promise<boolean> {
  try {
    let credentials = '';
    const credFile = join(homedir(), '.claude', '.credentials.json');
    if (existsSync(credFile)) {
      credentials = readFileSync(credFile, 'utf-8');
    } else {
      const { stdout } = await execAsync(
        'security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null',
        { encoding: 'utf-8', timeout: 10000 }
      );
      credentials = stdout;
    }
    if (!credentials?.trim()) return false;

    const b64 = Buffer.from(credentials.trim()).toString('base64');
    await run(`mkdir -p ~/.claude && echo '${b64}' | base64 -d > ~/.claude/.credentials.json`);
    return true;
  } catch {
    return false;
  }
}

/** Whether a vendor has an owner, whose sign-in leaves this computer for no agent. */
function staysHere(vendor: 'github' | 'gitlab'): boolean {
  if (!listOwnerships().some((ownership) => ownership.vendor === vendor)) return false;
  console.warn(`[remote] One agent alone writes at ${vendorLabel(vendor)} here, so the sign-in for it was not copied to the remote computer.`);
  return true;
}

/**
 * Sync GitHub CLI authentication to the remote VM.
 *
 * Copying hosts.yml is not enough: gh commonly stores the token in the OS
 * keyring, leaving hosts.yml token-less. Export the live token via
 * `gh auth token` and log in on the VM, then wire gh as the git https
 * credential helper so clone/push authenticate.
 *
 * While GitHub has one writer (PAN-8213) nothing is copied: an agent there would write with it, and nobody is asked.
 */
export async function syncGitHubAuth(run: VmRun): Promise<boolean> {
  if (staysHere('github')) return false;
  try {
    // `gh auth token` reads the local credential store and calls no API: cost 0.
    const { stdout } = await runGh(['auth', 'token'], {
      caller: 'cli',
      timeout: 10000,
      onSuccess: () => ({ cost: 0, estimated: false }),
    });
    const token = stdout.trim();
    if (!token) return false;

    const b64 = Buffer.from(token).toString('base64');
    const result = await run(
      `echo '${b64}' | base64 -d | gh auth login --with-token && gh auth setup-git`
    );
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/** Sync GitLab CLI (glab) authentication to the remote VM. Not while GitLab has one writer, as for GitHub. */
export async function syncGitLabAuth(run: VmRun): Promise<boolean> {
  if (staysHere('gitlab')) return false;
  const glabConfigPath = join(homedir(), '.config', 'glab-cli', 'config.yml');
  if (!existsSync(glabConfigPath)) return false;

  try {
    const content = readFileSync(glabConfigPath, 'utf-8');
    const b64 = Buffer.from(content).toString('base64');
    await run(`mkdir -p ~/.config/glab-cli && echo '${b64}' | base64 -d > ~/.config/glab-cli/config.yml`);
    return true;
  } catch {
    return false;
  }
}

/** Sync all credentials needed for remote workspace operation */
export async function syncAllCredentials(run: VmRun): Promise<{ claude: boolean; github: boolean }> {
  const [claude, github] = await Promise.all([
    syncClaudeCredentials(run),
    syncGitHubAuth(run),
  ]);
  return { claude, github };
}

/** Configure Claude Code on a VM for autonomous operation */
export async function configureClaudeCode(run: VmRun): Promise<void> {
  await run('mkdir -p ~/.claude');

  // Set onboarding complete + pre-trust /workspace so the agent doesn't
  // hang at the "do you trust this folder?" dialog on first launch, and
  // pre-acknowledge the Bypass Permissions disclaimer (default "No, exit"),
  // as preTrustDirectory() does for local workspaces (PAN-4295 smoke test).
  // Also dismiss the one-shot "Make auto mode your default permission mode?"
  // nudge: settings.json below always sets a non-auto defaultMode, so an
  // eligible account sees it on every fresh VM and it swallows the first
  // message (PAN-4738). Key verified in Claude Code 2.1.293 and 2.1.316.
  const onboardingScript = `
import json, os
path = os.path.expanduser("~/.claude.json")
data = {}
if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)
data["hasCompletedOnboarding"] = True
data["lastOnboardingVersion"] = "2.0.50"
data["${BYPASS_PERMISSION_MODE}ModeAccepted"] = True
data["hasSeenAutoDefaultNudge"] = True
projects = data.setdefault("projects", {})
ws = projects.setdefault("/workspace", {})
ws["hasTrustDialogAccepted"] = True
with open(path, "w") as f:
    json.dump(data, f, indent=2)
`;
  const scriptB64 = Buffer.from(onboardingScript).toString('base64');
  await run(`echo '${scriptB64}' | base64 -d | python3`);

  // Write ~/.claude/settings.json honoring the user's Overdeck permission mode.
  // The defaultMode here is the fallback applied to any `claude` invocation on the
  // VM that doesn't pass --permission-mode; hardcoding bypass would silently
  // escalate any unflagged invocation even when the user has chosen Auto.
  const settings = JSON.stringify(buildClaudeUserSettings());
  const settingsB64 = Buffer.from(settings).toString('base64');
  await run(`echo '${settingsB64}' | base64 -d > ~/.claude/settings.json`);

  const localMcpPath = join(homedir(), '.claude', 'mcp.json');
  if (existsSync(localMcpPath)) {
    try {
      const localMcpConfig = JSON.parse(readFileSync(localMcpPath, 'utf-8'));
      const remoteMcpConfig = getIsolatedPlaywrightMcpConfig(localMcpConfig);
      if (remoteMcpConfig) {
        const mcpB64 = Buffer.from(JSON.stringify(remoteMcpConfig, null, 2) + '\n').toString('base64');
        await run(`echo '${mcpB64}' | base64 -d > ~/.claude/mcp.json`);
      }
    } catch {
      // Non-fatal: remote Claude Code can still run without local MCP mirroring
    }
  }
}

/** Copy essential skills from local ~/.overdeck/skills/ to remote VM */
export async function copySkillsToVm(run: VmRun): Promise<void> {
  const skillsDir = join(homedir(), '.overdeck', 'skills');
  if (!existsSync(skillsDir)) return;

  await run('mkdir -p ~/.claude/skills');

  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const localPath = join(skillsDir, entry.name);
      const content = readFileSync(localPath, 'utf-8');
      const b64 = Buffer.from(content).toString('base64');
      await run(`echo '${b64}' | base64 -d > ~/.claude/skills/${entry.name}`);
    }
  } catch {
    // Non-fatal: skills are optional
  }
}
