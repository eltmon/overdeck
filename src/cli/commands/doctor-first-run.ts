/**
 * `pan doctor` core-command and first-run login rows (PAN-4282 D9, FR-24).
 *
 * `checkCoreCommands` emits the rows the old `requiredCommands` loop in
 * doctor.ts emitted (git, tmux, Node.js), except tmux becomes a `warn` — not
 * an `error` — when the host terminal backend is Herdr, where agents don't
 * need tmux (it still hosts plain terminals in the dashboard terminal
 * drawer). Windows has no tmux row (PAN-8131). `checkFirstRunLogins` adds Claude and GitHub CLI login rows; both
 * are skipped when their CLI isn't installed, because the CLI's own presence
 * row already reports that.
 *
 * `checkCodingAgentRows` (PAN-6202) reports whether any coding agent is ready
 * (never an error: Overdeck runs without one), then the login rows and the
 * Claude Code rows, which are only notes when another coding agent is ready.
 *
 * `CheckResult` is structurally identical to doctor.ts's; re-declared (like
 * doctor-herdr.ts and doctor-inotify.ts) to avoid a module cycle.
 */

import {
  checkClaudeLogin,
  checkGhLogin,
  type ClaudeLoginCheck,
  type GhLoginCheck,
} from '../../lib/first-run-checks.js';
import type { TerminalBackendName } from '../../lib/terminal-backends/types.js';
import {
  checkCodingAgents,
  CODING_AGENT_SETUP,
  SUGGESTED_CODING_AGENT_IDS,
  type CodingAgentsReport,
  type CodingAgentStatus,
} from '../../lib/coding-agent-readiness.js';
import { PREREQUISITES } from '../../lib/system-prerequisites.js';
import { checkClaudeCode } from './doctor-claude-code.js';

interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface FirstRunDoctorDeps {
  backend: TerminalBackendName;
  has: (cmd: string) => boolean;
  claudeLogin: () => Promise<ClaudeLoginCheck>;
  ghLogin: () => Promise<GhLoginCheck>;
}

export function checkCoreCommands(
  deps: Pick<FirstRunDoctorDeps, 'backend' | 'has'> & { platform?: NodeJS.Platform },
): CheckResult[] {
  const checks: CheckResult[] = [];

  checks.push(
    deps.has('git')
      ? { name: 'Git', status: 'ok', message: 'Installed' }
      : { name: 'Git', status: 'error', message: 'Not found', fix: 'Install git' },
  );

  if ((deps.platform ?? process.platform) === 'win32') {
    // Overdeck does not use tmux there.
  } else if (deps.has('tmux')) {
    checks.push({ name: 'tmux', status: 'ok', message: 'Installed' });
  } else if (deps.backend === 'herdr') {
    checks.push({
      name: 'tmux',
      status: 'warn',
      message: 'Not found (optional under Herdr: plain terminals need it)',
      fix: 'Install tmux: apt install tmux / brew install tmux',
    });
  } else {
    checks.push({
      name: 'tmux',
      status: 'error',
      message: 'Not found',
      fix: 'Install tmux: apt install tmux / brew install tmux',
    });
  }

  checks.push(
    deps.has('node')
      ? { name: 'Node.js', status: 'ok', message: 'Installed' }
      : { name: 'Node.js', status: 'error', message: 'Not found', fix: 'Install Node.js 18+' },
  );

  return checks;
}

export async function checkFirstRunLogins(
  deps: Pick<FirstRunDoctorDeps, 'claudeLogin' | 'ghLogin' | 'has'> & {
    /** PAN-6202: labels of other ready coding agents; with any, a signed-out Claude is only a note. */
    otherReadyLabels?: readonly string[];
  },
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];

  if (deps.has('claude')) {
    const claude = await deps.claudeLogin();
    const others = deps.otherReadyLabels ?? [];
    checks.push(
      claude.ok
        ? { name: 'Claude login', status: 'ok', message: claude.detail }
        : others.length > 0
          ? { name: 'Claude login', status: 'ok', message: `${claude.detail} (optional: ${others.join(', ')} ready)` }
          : { name: 'Claude login', status: 'warn', message: claude.detail, fix: 'Run: claude, then /login' },
    );
  }

  if (deps.has('gh')) {
    const gh = await deps.ghLogin();
    checks.push(
      gh.ok
        ? { name: 'GitHub login', status: 'ok', message: 'Signed in' }
        : { name: 'GitHub login', status: 'warn', message: 'Not signed in', fix: 'Run: gh auth login' },
    );
  }

  return checks;
}

export interface CodingAgentRowsDeps {
  codingAgents: () => Promise<CodingAgentsReport>;
  /** doctor's PATH check, passed in by doctor.ts. */
  has: (cmd: string) => boolean;
  ghLogin: () => Promise<GhLoginCheck>;
  claudeLogin: () => Promise<ClaudeLoginCheck>;
  claudeCode: typeof checkClaudeCode;
  platform: NodeJS.Platform;
}

const CLAUDE_PREREQUISITE_ID = 'claude';

function installHint(prerequisiteId: string, platform: NodeJS.Platform): string | null {
  const install = PREREQUISITES.find((entry) => entry.id === prerequisiteId)?.install;
  if (!install) return null;
  return platform === 'darwin' ? install.mac : platform === 'win32' ? install.win : install.linux;
}

function signInFix(agent: CodingAgentStatus | undefined): string | undefined {
  if (!agent) return undefined;
  if (agent.signInCommands.length > 0) return `Run: ${agent.signInCommands.join(' then ')}`;
  return agent.signInHint ?? undefined;
}

function codingAgentRow(report: CodingAgentsReport, platform: NodeJS.Platform): CheckResult {
  const name = 'Coding agent';
  const labels = (agents: CodingAgentStatus[]) => agents.map((agent) => agent.label).join(', ');
  if (report.state === 'ready') {
    return { name, status: 'ok', message: `Ready: ${labels(report.agents.filter((agent) => agent.ready))}` };
  }
  if (report.state === 'needs-sign-in') {
    const signInAgent = report.agents.find((agent) => agent.harness === report.signInHarness);
    return {
      name,
      status: 'warn',
      message: `Installed but not signed in: ${labels(report.agents.filter((agent) => agent.installed))}`,
      fix: signInFix(signInAgent),
    };
  }
  const suggestions = SUGGESTED_CODING_AGENT_IDS.map((id) => {
    const label = CODING_AGENT_SETUP.find((entry) => entry.prerequisiteId === id)?.label ?? id;
    const hint = installHint(id, platform);
    return hint ? `${label} (${hint})` : label;
  });
  return {
    name,
    status: 'warn',
    message: 'None installed. Agents need one; the dashboard, projects and terminals work without one.',
    fix: `Install one: ${suggestions.join('; ')}`,
  };
}

/**
 * PAN-6202: the Coding agent row, then the Claude and GitHub login rows, then
 * the Claude Code rows. None of them is an error; a missing or signed-out
 * Claude Code is only a note while another coding agent is ready. The Claude
 * login is read from the readiness report, so it is probed once.
 */
export async function checkCodingAgentRows(
  deps: Partial<CodingAgentRowsDeps> & Pick<CodingAgentRowsDeps, 'has'>,
): Promise<CheckResult[]> {
  const resolved: CodingAgentRowsDeps = {
    codingAgents: () => checkCodingAgents(),
    // A process of its own knows no refused token, and a person asks: GitHub decides.
    ghLogin: () => checkGhLogin({ force: true }),
    claudeLogin: () => checkClaudeLogin(),
    claudeCode: checkClaudeCode,
    platform: process.platform,
    ...deps,
  };
  const safeClaudeLogin = () => resolved.claudeLogin()
    .catch((): ClaudeLoginCheck => ({ ok: false, detail: 'Sign-in could not be checked' }));

  let report: CodingAgentsReport;
  try {
    report = await resolved.codingAgents();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      { name: 'Coding agent', status: 'warn', message: `Could not check coding agents: ${message}` },
      ...await checkFirstRunLogins({ has: resolved.has, ghLogin: resolved.ghLogin, claudeLogin: safeClaudeLogin, otherReadyLabels: [] }),
      ...await resolved.claudeCode({ readyAgentLabels: [] }),
    ];
  }

  const claude = report.agents.find((agent) => agent.prerequisiteId === CLAUDE_PREREQUISITE_ID);
  const otherReadyLabels = report.agents
    .filter((agent) => agent.ready && agent.prerequisiteId !== CLAUDE_PREREQUISITE_ID)
    .map((agent) => agent.label);
  const claudeLogin = async (): Promise<ClaudeLoginCheck> => (
    claude && claude.signIn !== 'unchecked'
      ? { ok: claude.signIn === 'ok', detail: claude.signInDetail ?? '' }
      : safeClaudeLogin()
  );

  return [
    codingAgentRow(report, resolved.platform),
    ...await checkFirstRunLogins({ has: resolved.has, ghLogin: resolved.ghLogin, claudeLogin, otherReadyLabels }),
    ...await resolved.claudeCode({ readyAgentLabels: otherReadyLabels }),
  ];
}
