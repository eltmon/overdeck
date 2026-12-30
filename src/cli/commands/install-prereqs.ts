/**
 * `pan install` prerequisite gate (PAN-4282 D14, FR-23).
 *
 * Docker, ast-grep, the coding agent (PAN-6202) and — under the Herdr
 * terminal backend — tmux are forgiven: their absence prints a warning
 * instead of failing the gate.
 * Node, git, and (under the tmux backend) tmux still block install. Pure and
 * child-process-free so it is testable without importing `inquirer`/`ora`.
 */

import type { TerminalBackendName } from '../../lib/terminal-backends/types.js';
import type { CodingAgentsReport } from '../../lib/coding-agent-readiness.js';

export interface PrereqResult {
  name: string;
  passed: boolean;
  message: string;
  fix?: string;
}

/** The tmux line. None on Windows, where Overdeck does not use tmux (PAN-8131). */
export function tmuxPrereq(hasTmux: boolean, platform: NodeJS.Platform = process.platform): PrereqResult[] {
  if (platform === 'win32') return [];
  return [{
    name: 'tmux',
    passed: hasTmux,
    message: hasTmux ? 'installed' : 'not found',
    fix: 'apt install tmux / brew install tmux',
  }];
}

/**
 * Prerequisites whose failure warns instead of failing the gate. `mkcert`,
 * `ttyd` and `Herdr` are auto-installed later in `pan install` and already
 * print "will auto-install" in `printPrereqStatus` — no extra warning line.
 * `jq` is also auto-installed later (PAN-6656), but its line never says
 * "will auto-install"; the jq step itself reports what happened. tmux is
 * forgiven only under the Herdr backend, where agents don't need it.
 */
export function forgivenPrereqNames(backend: TerminalBackendName): string[] {
  return ['mkcert', 'ttyd', 'jq', 'Herdr', 'Docker', 'ast-grep', 'Coding agent', ...(backend === 'herdr' ? ['tmux'] : [])];
}

export function evaluatePrereqGate(
  results: readonly PrereqResult[],
  backend: TerminalBackendName,
  platform: NodeJS.Platform = process.platform,
): { allPassed: boolean; warnings: string[] } {
  const forgiven = new Set(forgivenPrereqNames(backend));
  const allPassed = results.filter((result) => !forgiven.has(result.name)).every((result) => result.passed);

  const warnings: string[] = [];
  for (const result of results) {
    if (result.passed || !forgiven.has(result.name)) continue;
    if (result.name === 'Docker') {
      warnings.push(
        result.message === 'not running'
          ? 'Docker not running — workspace containers are unavailable until it starts.'
          : 'Docker not found — workspace containers are unavailable until it is installed.',
      );
    } else if (result.name === 'ast-grep') {
      warnings.push('ast-grep missing — will be installed later.');
    } else if (result.name === 'tmux') {
      const hint = platform === 'darwin' ? 'brew install tmux' : 'sudo apt install tmux';
      warnings.push(`tmux missing — plain terminals in the dashboard need it (${hint}).`);
    } else if (result.name === 'Coding agent') {
      warnings.push(
        'No coding agent is ready — agents cannot start until you install and sign in to one '
        + '(Claude Code, Codex, Pi or OpenCode). The dashboard, projects and terminals work without one.',
      );
    }
  }

  return { allPassed, warnings };
}

/**
 * PAN-6202: the `Coding agent` prerequisite line. It reports which coding
 * agent is ready; `pan install` never installs one (choosing one means
 * choosing an account and a provider), and the name is forgiven, so it only
 * warns.
 */
export function codingAgentPrereq(report: CodingAgentsReport): PrereqResult {
  const name = 'Coding agent';
  const labels = (ready: boolean) => report.agents
    .filter((agent) => (ready ? agent.ready : agent.installed))
    .map((agent) => agent.label)
    .join(', ');
  if (report.state === 'ready') return { name, passed: true, message: `ready: ${labels(true)}` };
  if (report.state === 'needs-sign-in') {
    const signInAgent = report.agents.find((agent) => agent.harness === report.signInHarness);
    const fix = signInAgent && signInAgent.signInCommands.length > 0
      ? `Run: ${signInAgent.signInCommands.join(' then ')}`
      : signInAgent?.signInHint ?? undefined;
    return { name, passed: false, message: `not signed in: ${labels(false)}`, fix };
  }
  return { name, passed: false, message: 'none installed', fix: 'Install Claude Code, Codex, Pi or OpenCode' };
}
